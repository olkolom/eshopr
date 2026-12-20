const { parseRefundAccount } = require('./public/refund-account')

const { normalizeParcelNumber, parcelNumberError } = require('./public/parcel-number')

const labels = { cancel: 'Storno', unclaimed: 'Nepřevzatá zásilka', voucher: 'Poukaz' }

function editValues(record, items) {
    const selected = new Set(record.items.map(returnKey))
    let method = record.refundMethod
    let comment = record.comment || ''
    for (const [key, label] of Object.entries(labels)) {
        if ((method === key || !method) && (comment === label || comment.startsWith(label + ': '))) {
            method = key
            comment = comment.slice(label.length).replace(/^: /, '')
            break
        }
    }
    return {
        ...record, comment, method: method || (record.account ? 'bank' : 'card'),
        acc: record.bank ? record.account + '/' + record.bank : record.account,
        selected: new Set(items.filter(item => selected.has(returnKey(item))))
    }
}

function isOnlineTransfer(payment) {
    return payment?.trim() === 'Online bankovní převod'
}

function readRefund(query, payment, editing) {
    const method = query.refundMethod
    const comment = typeof query.comment === 'string' ? query.comment.trim() : ''
    if (typeof method === 'string' && Object.hasOwn(labels, method)) {
        const label = labels[method]
        return {
            refundMethod: method === 'voucher' ? method : '', account: '', bank: '', withoutForm: false, zasilkovna: false,
            comment: comment ? label + ': ' + comment : label
        }
    }
    // An empty method keeps unclassified returns out of automatic payouts.
    const refundMethod = method === 'bank' || method === 'card' ? method : ''
    const withoutForm = query.withoutForm === '1'
    const zasilkovna = query.zasilkovna === '1'
    const useAccount = refundMethod === 'bank' && !withoutForm
    if (useAccount && query.acc !== undefined && typeof query.acc !== 'string') {
        return { error: 'Neplatné číslo účtu' }
    }
    const input = useAccount ? (query.acc || '').trim() : ''
    if (useAccount && !input && !comment && !isOnlineTransfer(payment)) return { error: 'Není číslo účtu' }
    const details = input ? parseRefundAccount(input) : { account: '', bank: '' }
    if (!details) return { error: 'Zadejte platné číslo účtu ve tvaru 2000145399/0800 nebo platný IBAN.' }
    const refund = { refundMethod, withoutForm, zasilkovna, ...details, comment }
    if (refundMethod === 'bank' && withoutForm && editing?.returnReference && editing.account) {
        refund.account = editing.account
        refund.bank = editing.bank
    }
    if (refundMethod === 'bank' && !refund.account && isOnlineTransfer(payment)) {
        refund.refundMethod = 'card'
    }
    if (zasilkovna && query.zasilkovnaNumber !== undefined) {
        const number = normalizeParcelNumber(query.zasilkovnaNumber)
        if (number === null) return { error: parcelNumberError }
        if (number) refund.zasilkovnaNumber = number
    }
    return refund
}

function eligibleForRefund(item, command) {
    const completeBank = Boolean(item.account && item.bank)
    // Historical returns used an empty account to identify card refunds.
    if (item.refundMethod === undefined) {
        if (command === 'paid') return true
        return command === 'card' ? !item.account : completeBank
    }
    if (item.refundMethod === 'card') return command === 'card' || command === 'paid'
    return item.refundMethod === 'bank' && completeBank && (command === 'abo' || command === 'paid')
}

function deductPostage(sum, skOrder) {
    return Math.min(0, sum + (skOrder ? 99 : 80))
}

function buildReturn(data, skOrder) {
    const delivery = !data.delivery ? 0 : data.delivery * -1;
    const payment = !data.payment ? 0 : data.payment * -1;
    const date = new Date().toISOString().slice(0,10);
    let newReturn = {
        ...data,
        delivery,
        payment,
        date,
        totalSum: delivery + payment,
        totalPriceDif: 0,
        totalCount: 0,
        datePay: '',
        items: [],
    };
    data.items.forEach(source => {
        const item = { ...source }
        let itemCount = item.count;
        item.price = Math.round(item.price * -1 / item.count);
        item.storePrice *= -1;
        item.count = -1;
        item.saved = false;
        while (itemCount > 0) {
            newReturn.totalSum += item.price;
            newReturn.totalPriceDif += item.price - item.storePrice;
            newReturn.totalCount--;
            newReturn.items.push(item);
            itemCount--;
        };
    });
    // Refunds are negative. Deduct postage once without creating a charge.
    if (data.zasilkovna) {
        newReturn.totalSum = deductPostage(newReturn.totalSum, skOrder)
    }
    if (data.refundMethod === 'voucher') newReturn.totalSum = 0
    return newReturn
}

function returnKey(item) {
    return JSON.stringify([String(item.productId), String(item.size ?? '')])
}

async function findReturnedItems(collection, order, items, excludeId) {
    const filter = excludeId ? { order, _id: { $ne: excludeId } } : { order }
    const previous = await collection.find(filter, {
        projection: { 'items.productId': 1, 'items.size': 1 }
    }).toArray()
    const returned = new Set(previous.flatMap(ret => ret.items.map(returnKey)))
    return items.filter(item => returned.has(returnKey(item)))
}

async function ensureParcelIndex(collection) {
    await collection.createIndex({ zasilkovnaNumber: 1 }, {
        unique: true, partialFilterExpression: { zasilkovnaNumber: { $gt: '' } }
    })
}

async function insertReturn(collection, data, skOrder, editing) {
    // Protect concurrent inserts without requiring older returns to be migrated.
    await collection.createIndex({ order: 1, returnKeys: 1 }, {
        unique: true, partialFilterExpression: { returnKeys: { $exists: true } }
    })
    if (data.zasilkovnaNumber) {
        const filter = { zasilkovnaNumber: data.zasilkovnaNumber }
        if (editing) filter._id = { $ne: editing._id }
        if (await collection.findOne(filter, { projection: { _id: 1 } })) return { duplicateParcel: true }
        await ensureParcelIndex(collection)
    }
    const findConflicts = () => findReturnedItems(collection, data.order, data.items, editing?._id)
    const conflicts = await findConflicts()
    if (conflicts.length) return { conflicts }

    const record = buildReturn(data, skOrder)
    record.returnKeys = data.items.map(returnKey)
    try {
        if (editing) {
            record.date = editing.date
            record.inTransit = true
            const update = { $set: record, $inc: { revision: 1 } }
            if (!record.zasilkovnaNumber) update.$unset = { zasilkovnaNumber: '' }
            const result = await collection.updateOne({
                _id: editing._id, order: data.order, inTransit: true,
                revision: editing.revision ?? null
            }, update)
            if (!result.matchedCount) return { stale: true }
        } else {
            await collection.insertOne(record)
        }
    } catch (error) {
        if (error.code === 11000) {
            if (error.keyPattern?.zasilkovnaNumber) return { duplicateParcel: true }
            const conflicts = await findConflicts()
            if (conflicts.length) return { conflicts }
        }
        throw error
    }
    return { record }
}

module.exports = { isOnlineTransfer, deductPostage, ensureParcelIndex, returnKey, readRefund, eligibleForRefund, buildReturn, insertReturn, findReturnedItems, editValues }

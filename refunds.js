const { parseRefundAccount } = require('./public/refund-account')

function readRefund(query) {
    const method = query.refundMethod
    const comment = typeof query.comment === 'string' ? query.comment.trim() : ''
    if (method === 'cancel' || method === 'unclaimed') {
        const label = method === 'cancel' ? 'Storno' : 'Nepřevzatá zásilka'
        return {
            refundMethod: '', account: '', bank: '', withoutForm: false, zasilkovna: false,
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
    if (useAccount && !input && !comment) return { error: 'Není číslo účtu' }
    const details = input ? parseRefundAccount(input) : { account: '', bank: '' }
    if (!details) return { error: 'Zadejte platné číslo účtu ve tvaru 2000145399/0800 nebo platný IBAN.' }
    return { refundMethod, withoutForm, zasilkovna, ...details, comment }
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
    data.items.forEach(item => {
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
        newReturn.totalSum = Math.min(0, newReturn.totalSum + (skOrder ? 99 : 80))
    }
    return newReturn
}

module.exports = { readRefund, eligibleForRefund, buildReturn }

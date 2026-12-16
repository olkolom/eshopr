const { simpleParser } = require('mailparser')
const { parseRefundAccount } = require('./public/refund-account')
const { normalizeParcelNumber } = require('./public/parcel-number')
const { getOrder } = require('./getorders')
const { buildReturn, insertReturn, returnKey, deductPostage, ensureParcelIndex } = require('./refunds')

async function parseMessage(source) {
  const mail = await simpleParser(source, { skipImageLinks: true })
  if (mail.from?.value.length !== 1) return
  const domain = mail.from.value[0].address?.split('@').pop().toLowerCase()
  // Only trust the receiving server's top authentication result for bank details.
  const auth = mail.headerLines.find(h => h.key === 'authentication-results')?.line || ''
  if (!/^authentication-results:\s*mx\.google\.com;/i.test(auth) ||
      !/\bdmarc=pass\b/i.test(auth) || auth.match(/header\.from=([^;\s]+)/i)?.[1]?.toLowerCase() !== domain) return
  const text = (mail.text || '').replace(/\s+/g, ' ')
  if (domain === 'primigistore.cz' && mail.subject === 'Žádost o vrácení zboží byla přijata') {
    const order = text.match(/z objednávky č\.\s*(\d+)\b/i)?.[1]
    const returnReference = text.match(/Vratka č\.\s*(VR\d+)\b/i)?.[1]
    if (!order || !returnReference) return
    const marker = 'Bankovní účet pro vrácení peněz'
    const raw = text.match(/Bankovní účet pro vrácení peněz:\s*(.*?)\s*(?=Měna:|$)/i)?.[1]
    const details = raw && parseRefundAccount(raw)
    if (text.toLowerCase().includes(marker.toLowerCase()) && !details) return
    return { order, returnReference, ...details }
  }
  if (domain === 'zasilkovna.cz' && mail.subject === 'Příjemce vytvořil vratku') {
    const order = text.match(/Číslo objednávky:\s*(\d+)\b/i)?.[1]
    const parcel = text.match(/Číslo vratky:\s*(Z[\d ]+)/i)?.[1]
    const zasilkovnaNumber = normalizeParcelNumber(parcel)
    if (order && zasilkovnaNumber) return { order, zasilkovnaNumber }
  }
}

// One instance per poll. Preview keeps projected changes in memory so paired
// messages see the same order state they would see during a live run.
function importer(db, write = false) {
  const returns = db.collection('returns')
  const preview = new Map()
  const projectedIds = new Map()
  return async function apply(message) {
    const { order, returnReference, zasilkovnaNumber, account, bank } = message
    const key = returnReference ? 'returnReference' : 'zasilkovnaNumber'
    const identity = { [key]: message[key] }
    const duplicate = projectedIds.get(message[key]) || await returns.findOne(identity)
    if (duplicate) return duplicate.order === order ? 'duplicate' : 'review'
    const previous = preview.get(order) || await returns.find({ order }).toArray()
    const pending = previous.filter(r => r.inTransit === true)
    const current = pending[0]
    if (pending.length > 1 || current?.[key]) return 'review'
    const data = await getOrder(order, db)
    if (!data?.items) return 'review'
    const method = ['Platební karta', 'Platební karta online'].includes(data.payment?.trim()) ? 'card' : 'bank'
    const patch = { ...identity }
    if (account) {
      if (current?.account && (current.account !== account || current.bank !== bank)) return 'review'
      Object.assign(patch, { refundMethod: 'bank', account, bank })
    }
    if (returnReference) patch.withoutForm = true
    if (zasilkovnaNumber) patch.zasilkovna = true

    if (current) {
      if (!['bank', 'card'].includes(current.refundMethod) ||
          (account && current.refundMethod === 'card' && (!current.gmailCreated || current.revision))) return 'review'
      if (zasilkovnaNumber && !current.zasilkovna) {
        if (!Number.isFinite(current.totalSum)) return 'review'
        patch.totalSum = deductPostage(current.totalSum, data.skOrder)
      }
    }
    if (write) {
      if (returnReference) {
        await returns.createIndex({ returnReference: 1 }, {
          unique: true, partialFilterExpression: { returnReference: { $gt: '' } }
        })
      } else if (current) await ensureParcelIndex(returns)
    }
    if (current) {
      if (write) {
        const result = await returns.updateOne({
          _id: current._id, order, inTransit: true, revision: current.revision ?? null
        }, { $set: patch, $inc: { revision: 1 } })
        if (!result.matchedCount) return 'review'
      } else {
        Object.assign(current, patch)
        projectedIds.set(message[key], current)
        preview.set(order, previous)
      }
      return 'update'
    }

    const taken = new Set(previous.flatMap(r => r.items.map(returnKey)))
    const items = data.items.filter(item => !taken.has(returnKey(item)))
    if (!items.length) return 'review'
    const input = {
      order, items, gmailCreated: true, inTransit: true, withoutForm: true, zasilkovna: false,
      refundMethod: method, account: '', bank: '', comment: '',
      delivery: previous.some(r => r.delivery) ? 0 : data.deliveryPrice,
      payment: previous.some(r => r.payment) ? 0 : data.paymentPrice,
      ...patch
    }
    if (write) {
      const result = await insertReturn(returns, input, data.skOrder)
      if (!result.record) return 'review'
    } else {
      const record = buildReturn(input, data.skOrder)
      projectedIds.set(message[key], record)
      preview.set(order, [...previous, record])
    }
    return 'create'
  }
}

module.exports = { parseMessage, importer }

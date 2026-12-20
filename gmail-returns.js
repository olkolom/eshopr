const { parseDocument, DomUtils } = require('htmlparser2')
const { simpleParser } = require('mailparser')
const { parseRefundAccount } = require('./public/refund-account')
const { normalizeParcelNumber } = require('./public/parcel-number')
const { getOrder } = require('./getorders')
const { isOnlineTransfer, buildReturn, insertReturn, returnKey, deductPostage, ensureParcelIndex } = require('./refunds')

function productRows(html) {
  if (!html) return
  const rows = []
  const text = node => DomUtils.textContent(node).replace(/\s+/g, ' ').trim()
  for (const tr of DomUtils.getElementsByTagName('tr', parseDocument(html).children)) {
    const cells = tr.children.filter(node => node.name === 'td')
    if (cells.length !== 4) continue
    const images = DomUtils.getElementsByTagName('img', cells[0].children)
    if (!images.length && !/Velikost/i.test(text(cells[1]))) continue
    const sizes = DomUtils.getElementsByTagName('div', cells[1].children)
      .map(text).filter(value => /^Velikost\s/i.test(value))
    const count = Number(text(cells[2]).match(/^(\d+)(?:\s*ks)?$/i)?.[1])
    if (images.length !== 1 || sizes.length !== 1 || !Number.isSafeInteger(count) || count < 1) return
    const picture = decodeURIComponent(new URL(images[0].attribs.src, 'https://www.primigistore.cz').pathname.split('/').pop())
    const size = sizes[0].split(' ')[2] === 'zima' ? sizes[0].split(' ')[3] : sizes[0].split(' ')[2]
    if (!picture || !size) return
    rows.push({ picture, size, count })
  }
  return rows.length ? rows : undefined
}

async function selectedItems(db, rows, available) {
  if (!rows?.length) return
  const products = await db.collection('products').find({
    pictures: { $in: rows.map(row => row.picture) }
  }, { projection: { pictures: 1, prodId: 1 } }).toArray()
  const selected = new Map()
  for (const row of rows) {
    const ids = new Set(products.filter(p => p.pictures.includes(row.picture)).map(p => String(p.prodId)))
    const matches = available.filter(item => ids.has(String(item.productId)) && String(item.size) === row.size)
    if (matches.length !== 1) return
    const item = matches[0]
    selected.set(item, (selected.get(item) || 0) + row.count)
  }
  // Manual returns reserve a whole product/size. Never silently round up a partial quantity.
  if ([...selected].some(([item, count]) => Number(item.count) !== count)) return
  return available.filter(item => selected.has(item))
}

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
    const selection = productRows(mail.html)
    if (!selection) return
    return { order, returnReference, ...details, selection }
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
    const method = isOnlineTransfer(data.payment) || ['Platební karta', 'Platební karta online'].includes(data.payment?.trim()) ? 'card' : 'bank'
    const patch = { ...identity }
    if (account) {
      if (current?.account && (current.account !== account || current.bank !== bank)) return 'review'
      Object.assign(patch, { refundMethod: 'bank', account, bank })
    }
    if (current?.refundMethod === 'bank' && !account && !current.account && isOnlineTransfer(data.payment)) {
      patch.refundMethod = 'card'
    }
    const taken = new Set(previous.filter(r => r !== current).flatMap(r => r.items.map(returnKey)))
    const available = data.items.filter(item => !taken.has(returnKey(item)))
    const items = returnReference ? await selectedItems(db, message.selection, available) : available
    if (returnReference && !items?.length) return 'review'
    const all = items.length === available.length
    const fees = {
      delivery: all && !previous.some(r => r !== current && r.delivery) ? data.deliveryPrice : 0,
      payment: all && !previous.some(r => r !== current && r.payment) ? data.paymentPrice : 0
    }
    if (returnReference) patch.withoutForm = true
    if (zasilkovnaNumber) patch.zasilkovna = true

    if (current) {
      if (!['bank', 'card'].includes(current.refundMethod) ||
          (account && current.refundMethod === 'card' && (!current.gmailCreated || current.revision))) return 'review'
      if (returnReference) {
        const keys = items.flatMap(item => Array(Number(item.count)).fill(returnKey(item))).sort()
        const existing = current.items.map(returnKey).sort()
        if (keys.length !== existing.length || keys.some((key, i) => key !== existing[i])) {
          if (!current.gmailCreated || current.revision || !current.zasilkovnaNumber ||
              keys.some(key => !existing.includes(key))) return 'review'
          const rebuilt = buildReturn({ items, ...fees, zasilkovna: current.zasilkovna }, data.skOrder)
          const { items: units, totalCount, totalPriceDif, totalSum, payment, delivery } = rebuilt
          Object.assign(patch, { items: units, returnKeys: items.map(returnKey), totalCount,
            totalPriceDif, totalSum, payment, delivery })
        }
      }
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

    if (!items.length) return 'review'
    const input = {
      order, items, gmailCreated: true, inTransit: true, withoutForm: true, zasilkovna: false,
      refundMethod: method, account: '', bank: '', comment: '',
      ...fees,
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

module.exports = { parseMessage, importer, selectedItems }

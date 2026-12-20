const { test, expect, mock } = require('bun:test')
const { parseMessage, importer, selectedItems } = require('./gmail-returns')
const { scanMailbox } = require('./gmail')
const { MongoClient } = require('mongodb')

const selection = [{ picture: 'shoe.jpg', size: '30', count: 1 }]
const shop = { selection, order: '123456789', returnReference: 'VR11111111', account: '2000145399', bank: '0800' }
const carrier = { order: shop.order, zasilkovnaNumber: 'Z0123456789' }

function mail(store, account = '2000145399/0800') {
  const domain = store ? 'primigistore.cz' : 'zasilkovna.cz'
  return Buffer.from([
    'From: test@' + domain,
    'Authentication-Results: mx.google.com; dmarc=pass header.from=' + domain,
    'Subject: ' + (store ? 'Žádost o vrácení zboží byla přijata' : 'Příjemce vytvořil vratku'),
    'Content-Type: text/html; charset=utf-8',
    '',
    store ? 'Vratka č. VR11111111 z objednávky č. 123456789 Bankovní účet pro vrácení peněz:' + account + 'Měna:CZK' +
      '<table><tr><td><img src="https://example.org/shoe.jpg?v=2"></td><td>Boty<div>Velikost bot 30</div></td><td>1 ks</td><td>500</td></tr></table>'
      : '<p>Původní zásilka: Z 111 1111 111</p>Číslo objednávky: 123456789 Číslo vratky:&nbsp;Z 012 3456 789'
  ].join('\r\n'))
}

test('extracts verified return details, rejecting invalid accounts and spoofed mail', async () => {
  expect(await parseMessage(mail(true))).toEqual(shop)
  expect(await parseMessage(mail(false))).toEqual(carrier)
  expect(await parseMessage(mail(true, '2000145398/0800'))).toBeUndefined()
  expect(await parseMessage(mail(true).toString().replace('dmarc=pass','dmarc=fail'))).toBeUndefined()
})

test('preview sorts by sender without changing flags, live retries after label failure', async () => {
  const release = mock()
  const client = {
    getMailboxLock: mock(() => ({ release })),
    mailbox: { path: 'app' }, capabilities: new Set(['X-GM-EXT-1']),
    fetch: () => [3, 4].map(uid => ({ uid, emailId: String(uid), labels: new Set(), source: mail(uid === 4) })),
    search: ({ emailId }) => [Number(emailId) + 10],
    fetchOne: uid => ({ emailId: String(uid - 10), labels: new Set() }),
    messageFlagsAdd: mock(() => true), messageFlagsRemove: mock(() => true).mockReturnValueOnce(false)
  }
  const apply = mock(() => 'duplicate')
  await scanMailbox(client, 'app', false, apply)
  expect(apply.mock.calls.map(args => args[0])).toEqual([shop, carrier])
  expect(client.messageFlagsAdd).not.toHaveBeenCalled()
  expect((await scanMailbox(client, 'app', true, apply)).failed).toBe(1)
  expect((await scanMailbox(client, 'app', true, apply)).failed).toBe(0)
  expect(release).toHaveBeenCalledTimes(5)
  client.fetch = () => [{ uid: 7, emailId: '7', labels: new Set(['app/processed']) }]
  apply.mockClear()
  expect((await scanMailbox(client, 'app', true, apply)).failed).toBe(0)
  expect(apply).not.toHaveBeenCalled()
  expect(client.messageFlagsRemove).toHaveBeenLastCalledWith(17, ['app'], { uid: true, useLabels: true })
})

test.if(process.env.GMAIL_TEST_LOCAL === '1')('isolated MongoDB import, retry, partial returns and fee handling', async () => {
  const mongo = new MongoClient('mongodb://127.0.0.1:37148', { serverSelectionTimeoutMS: 2000 })
  const db = mongo.db('gmail_test_' + crypto.randomUUID())
  const returns = db.collection('returns')
  let connected = false
  try {
    await mongo.connect()
    connected = true
    const preview = importer(db)
    const apply = importer(db, true)
    expect(await apply(shop)).toBe('review')
    await db.collection('products').insertOne({ prodId: '22222', pictures: ['other.jpg', 'shoe.jpg'] })
    for (const sk of [false, true]) {
      const order = sk ? '222222222' : shop.order
      const first = sk ? { order, zasilkovnaNumber: 'Z1111111111' } : shop
      const second = sk ? { ...shop, order, returnReference: 'VR22222222' } : carrier
      await db.collection('orders').insertOne({
        number: order, id_order: order, customer: { delivery_information: {} },
        delivery: { nazev_postovne: sk ? 'GLS Slovensko' : 'GLS', postovne: 50 },
        payment: { nazev_platba: 'Platební karta online', castka_platba: 10 },
        origin: { date: { date: '2026-01-01' } },
        row_list: ['11111','22222','22222'].map((product_number, i) => ({
          product_number, variant_description: i === 2 ? 'Velikost bot 31' : 'Velikost bot 30', count: 1, price_total_with_vat: 500
        }))
      })
      await returns.insertOne({ order, delivery: -50, items: [{ productId: '11111', size: '30' }] })
      expect(await preview(first)).toBe('create')
      expect(await preview(second)).toBe('update')
      expect(await returns.countDocuments({ order })).toBe(1)
      expect(await apply(first)).toBe('create')
      const filter = { order, inTransit: true }
      expect((await returns.findOne(filter)).refundMethod).toBe(sk ? 'card' : 'bank')
      if (!sk) {
        const original = returns.updateOne.bind(returns)
        const staleDb = { collection: name => name === 'returns' ? Object.assign(Object.create(returns), {
          async updateOne(query, update) {
            await original(filter, { $inc: { revision: 1 }, $set: { comment: 'staff' } })
            return original(query, update)
          }
        }) : db.collection(name) }
        expect(await importer(staleDb, true)(second)).toBe('review')
        expect((await returns.findOne(filter)).zasilkovna).toBe(false)
      }
      expect(await apply(second)).toBe('update')
      expect(await apply(first)).toBe('duplicate')
      expect(await apply(second)).toBe('duplicate')
      const record = await returns.findOne(filter)
      const { selection: ignored, ...fields } = { ...first, ...second }
      expect(record.returnKeys).toEqual([JSON.stringify(['22222','30'])])
      expect(record).toMatchObject({ ...fields, payment: 0, delivery: 0, revision: sk ? 1 : 2, withoutForm: true,
        zasilkovna: true, totalSum: -500 + (sk ? 99 : 80), totalCount: -1, refundMethod: 'bank' })
      if (!sk) expect(record.comment).toBe('staff')
      expect(record.items[0].productId).toBe('22222')
      expect(await apply({ order, returnReference: 'VR33333333' })).toBe('review')
      await returns.updateOne(filter, { $set: { inTransit: false } })
      expect(await apply({ order, returnReference: 'VR33333333' })).toBe('review')
    }
  } finally {
    if (connected) await db.dropDatabase()
    await mongo.close()
  }
})

test('matches each picture and size, rejecting ambiguous, incomplete or partial selections', async () => {
  const html = mail(true).toString().replace('</table>',
    '<tr><td><img src="/coat.jpg"></td><td><div>Velikost oblečení zima 140</div></td><td>1</td><td>900</td></tr></table>')
  const rows = (await parseMessage(html)).selection
  expect(rows).toEqual([...selection, { picture: 'coat.jpg', size: '140', count: 1 }])
  const products = [{ pictures: ['shoe.jpg'], prodId: 'A' }, { pictures: ['coat.jpg'], prodId: 'B' }]
  const db = { collection: () => ({ find: () => ({ toArray: async () => products }) }) }
  const shoe = { productId: 'A', size: '30', count: 1 }
  const coat = { productId: 'B', size: '140', count: 1 }
  expect(await selectedItems(db, rows, [shoe, { ...shoe, size: '31' }, coat])).toEqual([shoe, coat])
  expect(await selectedItems(db, rows, [shoe])).toBeUndefined()
  expect(await selectedItems(db, rows, [{ ...shoe, count: 2 }, coat])).toBeUndefined()
  expect(await parseMessage(html.replace('Velikost bot 30', ''))).toBeUndefined()
  products.push({ pictures: ['shoe.jpg'], prodId: 'C' })
  expect(await selectedItems(db, rows, [shoe, coat, { ...shoe, productId: 'C' }])).toBeUndefined()
})

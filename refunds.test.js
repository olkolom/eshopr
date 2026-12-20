const { test, expect } = require('bun:test')
const { readRefund, eligibleForRefund } = require('./refunds')
const ejs = require('ejs')

test('return form defaults to the original payment method with both flags off', async () => {
    for (const [payment, method] of [['Platební karta', 'card'], ['Platební karta online', 'card'], ['Dobírka', 'bank']]) {
        const html = await ejs.renderFile('views/ret_form.ejs', {
            id: 1, number: '1', items: [], delivery: '', deliveryPrice: 0, payment, paymentPrice: 0
        })
        expect(html).toContain('value="' + method + '" checked')
        expect(html).toContain('name="refundMethod" value="voucher"> Poukaz')
        expect(html.match(/<input[^>]*checked/g)).toHaveLength(1)
    }
})

test('only a comment or Bez formuláře waives a bank account', () => {
    const query = { refundMethod: 'bank', acc: ' ', comment: ' ', zasilkovna: '1' }
    expect(readRefund(query).error).toBeTruthy()
    expect(readRefund({ ...query, comment: 'note' }).error).toBeUndefined()
    expect(readRefund({ ...query, withoutForm: '1' })).toEqual({
        refundMethod: 'bank', account: '', bank: '', comment: '', withoutForm: true, zasilkovna: true
    })
})

test('missing or unknown methods save without authorizing a payout', () => {
    for (const refundMethod of [undefined, '', 'unknown']) {
        const refund = readRefund({ refundMethod, comment: 'poznámka' })
        expect(refund.error).toBeUndefined()
        expect(refund.refundMethod).toBe('')
        expect(refund.comment).toBe('poznámka')
        for (const action of ['card', 'abo', 'paid']) expect(eligibleForRefund(refund, action)).toBe(false)
    }
})

test('card refunds discard stale bank inputs and flags default to false', () => {
    expect(readRefund({ refundMethod: 'card', acc: '123', bank: '0100' })).toEqual({
        refundMethod: 'card', account: '', bank: '', comment: '', withoutForm: false, zasilkovna: false
    })
})

test('export and bulk payment eligibility preserve legacy behavior', () => {
    const actions = item => ['card', 'abo', 'paid'].filter(command => eligibleForRefund(item, command))
    const details = { account: '123', bank: '0100' }
    expect(actions({ refundMethod: 'card', account: '' })).toEqual(['card', 'paid'])
    expect(actions({ refundMethod: 'bank', ...details })).toEqual(['abo', 'paid'])
    expect(actions({ refundMethod: 'bank', account: '', withoutForm: true })).toEqual([])
    expect(actions({ refundMethod: 'bank', account: '123', bank: '' })).toEqual([])
    expect(actions({ account: '', bank: '' })).toEqual(['card', 'paid'])
    expect(actions(details)).toEqual(['abo', 'paid'])
    expect(actions({ account: '123', bank: '' })).toEqual(['paid'])
})

test('single account input preserves Czech prefixes and leading zeros', () => {
    const bank = acc => readRefund({ refundMethod: 'bank', acc, comment: 'note' })
    expect(bank('0019 / 0100')).toMatchObject({ account: '0019', bank: '0100' })
    expect(bank('19-2000145399/0800')).toMatchObject({ account: '19-2000145399', bank: '0800' })
    for (const input of ['18-2000145399/0800', '19-2000145398/0800', '0000/0100', '123', '123/123', '123/12345', '123/ABCD', '12345678901/0100']) {
        expect(bank(input).error).toBeTruthy()
    }
})

test('IBAN is normalized, checksum checked and kept pending', () => {
    const bank = acc => readRefund({ refundMethod: 'bank', acc })
    const refund = bank('cz65 0800 0000 1920 0014 5399')
    expect(refund).toMatchObject({ account: 'CZ6508000000192000145399', bank: '' })
    expect(bank('CZ6508000000192000145398').error).toBeTruthy()
    expect(bank('GB82 WEST 1234 5698 7654 32').account).toBe('GB82WEST12345698765432')
    for (const command of ['abo', 'card', 'paid']) expect(eligibleForRefund(refund, command)).toBe(false)
})

test('Czech IBAN with valid IBAN checksum but invalid domestic checksum is rejected', () => {
    expect(readRefund({ refundMethod: 'bank', acc: 'CZ9208000000192000145398' }).error).toBeTruthy()
})

test('Storno and Nepřevzatá zásilka store only a comment prefix and clear refund details', () => {
    for (const [refundMethod, label] of [['cancel', 'Storno'], ['unclaimed', 'Nepřevzatá zásilka']]) {
        const refund = readRefund({ refundMethod, acc: '19-2000145399/0800', withoutForm: '1',
            zasilkovna: '1', comment: ' poznámka ' })
        expect(refund).toEqual({ refundMethod: '', account: '', bank: '', withoutForm: false,
            zasilkovna: false, comment: label + ': poznámka' })
        expect(readRefund({ refundMethod }).comment).toBe(label)
        for (const action of ['card', 'abo', 'paid']) expect(eligibleForRefund(refund, action)).toBe(false)
    }
})

test('returns table combines bank details and marks Zásilkovna after the amount', async () => {
    const returns = [
        readRefund({ refundMethod: 'bank', acc: '19-2000145399/0800', zasilkovna: '1' }),
        readRefund({ refundMethod: 'card', withoutForm: '1' }),
        readRefund({ refundMethod: 'bank', withoutForm: '1' }),
        readRefund({ refundMethod: 'bank', acc: 'CZ6508000000192000145399' }),
        readRefund({ refundMethod: 'cancel' })
    ]
    const html = await ejs.renderFile('views/returns.ejs', { returns, isAdmin: false })
    const headers = Array.from(html.matchAll(/<th>(.*?)<\/th>/g), m => m[1])
    expect(headers.slice(4, 8)).toEqual(['Částka', 'Z', 'Vraceno', 'Účet'])
    expect(headers).not.toContain('Banka')
    const rows = Array.from(html.matchAll(/<td>(.*?)<\/td>/g), m => m[1])
    expect(rows.length).toBe(headers.length * returns.length)
    expect(rows.filter((_, i) => i % headers.length === 5)).toEqual(['Z', '', '', '', ''])
    expect(rows.filter((_, i) => i % headers.length === headers.indexOf('Účet'))).toEqual([
        '19-2000145399/0800', 'Karta', 'Bez formuláře', 'CZ6508000000192000145399', ''
    ])
})

test('Zásilkovna reduces the full refund once using the shipping SK markers', () => {
    const { slovakOrderMarker } = require('./getorders')
    const { buildReturn } = require('./refunds')
    const order = {
        customer: { delivery_information: { zip: '11000', phone: '600000000' } },
        delivery: { nazev_postovne: 'PPL' }
    }
    const refund = (zasilkovna, source) => buildReturn({
        zasilkovna, delivery: '70', payment: '30',
        items: [{ count: 2, price: 400, storePrice: 200 }]
    }, slovakOrderMarker(source))
    expect(refund(true, order)).toMatchObject({ totalSum: -420, totalCount: -2, delivery: -70, payment: -30 })
    expect(refund(false, order).totalSum).toBe(-500)
    for (const change of [
        { customer: { delivery_information: { zip: '81101' } } },
        { customer: { delivery_information: { phone: '+421900000000' } } },
        { delivery: { nazev_postovne: 'Zásilkovna Slovensko - výdej' } },
        { selected_currency: { code: 'EUR' }, total_per_vat: { 23: {} } },
        { selected_currency: { code: 'EUR' }, total_per_vat: { 0: {} } }
    ]) {
        expect(refund(true, { ...order, ...change }).totalSum).toBe(-401)
        expect(refund(false, { ...order, ...change }).totalSum).toBe(-500)
    }
    expect(buildReturn({ zasilkovna: true, items: [{ count: 1, price: 50, storePrice: 50 }] }, '+').totalSum).toBe(0)
})

test('only admins in Ready see download and payment controls', async () => {
    const buttons = async (isAdmin, isReady) => {
        const html = await ejs.renderFile('views/returns.ejs', { returns: [], isAdmin, isReady })
        return Array.from(html.matchAll(/href="(\/abo[^"]*)"[^>]*>([^<]+)</g), m => [m[2], m[1]])
    }
    expect(await buttons(true, false)).toEqual([['Ready', '/abo']])
    expect(await buttons(true, true)).toEqual([
        ['Card', '/abo?type=card'], ['Bank', '/abo?type=abo'], ['Uhrazeno', '/abo?save=true']
    ])
    expect(await buttons(false, false)).toEqual([])
    expect(await buttons(false, true)).toEqual([])
})

test('movement links each return to its own detail and keeps the order action', async () => {
    const number = '123'
    const returnId = '0123456789abcdef01234567'
    const html = await ejs.renderFile('views/ret_input.ejs', {
        searchItem: 'ABC 1*40',
        orders: [{ number, returnId, returnReference: 'VR123', status: 'Vratka' }, { number }]
    })
    expect(html).toMatch(/<th>Objednávka<\/th>\s*<th>Vratka<\/th>/)
    expect(html).toContain('<td>VR123</td>')
    expect(html).toContain('/return-info?id=' + returnId + '&amp;item=ABC%201*40">Info</a>')
    expect(html.match(/>Vrácení</g)).toHaveLength(1)
})

test('return detail shows return save dates independently of original sale dates', async () => {
    const item = { productId: 'ABC', size: '40', date: '2026-01-01', count: -1 }
    const data = {
        order: '123', date: '2026-02-01', delivery: 0, payment: 0, totalSum: -300,
        items: [{ ...item, saved: true, saveDate: '2026-02-03' }, { ...item, saved: false },
            { ...item, saved: true }]
    }
    const html = await ejs.renderFile('views/order.ejs', { ...data, isReturn: true })
    expect(html).toContain('2026-02-03')
    expect(html).toContain('Neuloženo')
    expect(html).toContain('Datum neznámé')
    expect(html).not.toContain(item.date)
    expect(html).not.toContain('>Vratka</a>')
    const order = await ejs.renderFile('views/order.ejs', { ...data, id: 123, number: '456' })
    expect(order).toContain('href="/return?orderid=456">Vratka</a>')
    expect(order).toContain(item.date)
    expect(order).not.toContain('2026-02-03')
})

test('returns list links separate returns for the same order', async () => {
    const returns = ['a', 'b'].map(c => ({ _id: c.repeat(24), order: '123', date: '2026-03-01' }))
    const html = await ejs.renderFile('views/returns.ejs', { returns, isAdmin: false })
    expect(html.match(/href="\/order\?orderid=123">123<\/a>/g)).toHaveLength(2)
    expect(html).not.toContain('onclick=')
    for (const ret of returns) expect(html).toContain(`<a href="/return-info?id=${ret._id}">${ret.date}</a>`)
})

test('both save buttons submit the order and only Na ceste requests transit', async () => {
    const html = await ejs.renderFile('views/ret_form.ejs', {
        id: 1, number: '00123', items: [], delivery: '', deliveryPrice: 0, payment: '', paymentPrice: 0
    })
    expect(html).toContain('<input type="hidden" name="order" value="00123">')
    expect(html).toMatch(/<button[^>]*type="submit">Uložit<\/button>/)
    expect(html).toMatch(/<button[^>]*type="submit" name="inTransit" value="true">Na ceste<\/button>/)
    expect(html.match(/name="inTransit"/g)).toHaveLength(1)
})

test('returns reject any overlap for the same order, including legacy and in-transit goods', async () => {
    const { insertReturn } = require('./refunds')
    const item = (productId, size) => ({ productId, size, count: 1, price: 100, storePrice: 100 })
    const records = [{ order: '123', items: [item('A', '40')] }]
    const collection = {
        async createIndex() {},
        find: ({ order }) => ({ toArray: async () => records.filter(ret => ret.order === order) }),
        async insertOne(record) { records.push(record) }
    }
    const save = (order, items, inTransit = false) => insertReturn(collection, { order, items, inTransit })
    const a = item('A', '40')
    const b = item('B', '40')
    const c = item('A', '41')
    expect(await save('123', [a, b], true)).toEqual({ conflicts: [a] })
    expect(records).toHaveLength(1)
    await save('123', [b, c], true)
    expect(await save('123', [b])).toEqual({ conflicts: [b] })
    expect(await save('123', [c], true)).toEqual({ conflicts: [c] })
    await save('456', [a, b])
    expect(records).toHaveLength(3)
    expect(await save('456', [a])).toEqual({ conflicts: [a] })
    expect(a.count).toBe(1)
    const html = await ejs.renderFile('views/ret_form.ejs', {
        id: 1, number: '123', items: [a, b], conflicts: [a], delivery: '', deliveryPrice: 0, payment: '', paymentPrice: 0
    })
    expect(html).toContain('Vratka nebyla uložena')
    expect(html).toContain('A / 40')
})

test('transit table shows only requested columns and restricts confirmed deletion to admins', async () => {
    const id = 'a'.repeat(24)
    const transitReturns = [{ _id: id, order: '123', returnReference: 'VR456', refundMethod: 'card', date: '2026-03-01' }]
    for (const isAdmin of [false, true]) {
        const html = await ejs.renderFile('views/ret_input.ejs', {
            orders: [], transitReturns, isAdmin, deleteReturnToken: 'test-token'
        })
        expect([...html.matchAll(/<th>(.*?)<\/th>/g)].map(match => match[1])).toEqual([
            'Datum', 'Objednávka', 'Vratka', 'Ks', 'Z', 'Číslo', 'Účet', 'Pozn', ...(isAdmin ? ['Smazat'] : [])
        ])
        expect(html).toContain('<td>VR456</td>')
        expect(html).toContain('Karta')
        expect(html).toContain('/return-info?id=' + id)
        expect(html.includes('method="post" action="/return/' + id + '/delete"')).toBe(isAdmin)
        expect(html.includes('onsubmit="return confirm(')).toBe(isAdmin)
        expect(html.includes('test-token')).toBe(isAdmin)
    }
})

test('returned goods stay visible without checkboxes and remaining items keep their original indices', async () => {
    const { findReturnedItems } = require('./refunds')
    const items = ['40', '41', '42'].map(size => ({ productId: 'ABC', size, count: 1 }))
    const collection = {
        find: ({ order }) => ({ toArray: async () => order === '123' ? [
            { items: [{ ...items[0] }] },
            { inTransit: true, items: [{ ...items[2] }] }
        ] : [] })
    }
    const render = returnedItems => ejs.renderFile('views/ret_form.ejs', {
        id: 1, number: '123', items, returnedItems, delivery: '', deliveryPrice: 0, payment: '', paymentPrice: 0
    })
    const html = await render(await findReturnedItems(collection, '123', items))
    expect(html.match(/Již ve vratce/g)).toHaveLength(2)
    expect(html.match(/name="item" value="\d+"/g)).toEqual(['name="item" value="1"'])
    expect(html.match(/type="submit"/g)).toHaveLength(2)
    const complete = await render(items)
    expect(complete).not.toMatch(/<input[^>]*name="item"/)
    expect(complete).not.toContain('type="submit"')
})

test('optional Zásilkovna number preserves leading zeros and appears after Z only for returns in transit', async () => {
    const query = { refundMethod: 'card', zasilkovna: '1', zasilkovnaNumber: ' z 001 2345 678 ' }
    const refund = readRefund(query)
    expect(refund.zasilkovnaNumber).toBe('Z0012345678')
    for (const change of [{ zasilkovnaNumber: ' ' }, { zasilkovna: undefined }, { refundMethod: 'cancel' },
        { refundMethod: 'unclaimed' }]) {
        expect(readRefund({ ...query, ...change })).not.toHaveProperty('zasilkovnaNumber')
    }
    const returns = [{ ...refund, order: '123', _id: 'a'.repeat(24) }]
    for (const transit of [true, false]) {
        const html = await ejs.renderFile('views/partials/returns_table.ejs', { parcelTable: transit, returns, isAdmin: false })
        if (!transit) {
            expect(html).not.toContain('<th>Číslo</th>')
            expect(html).not.toContain('Z0012345678')
            continue
        }
        expect(html).toMatch(/<th>Z<\/th>\s*<th>Číslo<\/th>/)
        expect(html).toMatch(/<td>Z<\/td>\s*<td>Z 001 2345 678<\/td>/)
    }
})

test('Poukaz zeroes only the refund amount and preserves the price difference', () => {
    const { buildReturn } = require('./refunds')
    const voucher = readRefund({ refundMethod: 'voucher', comment: '  výměna ', zasilkovna: '1', acc: 'invalid' })
    expect(voucher.comment).toBe('Poukaz: výměna')
    expect(readRefund({ refundMethod: 'voucher' }).comment).toBe('Poukaz')
    expect(voucher.zasilkovna).toBe(false)
    expect(voucher.account).toBe('')
    const record = buildReturn({
        ...voucher, delivery: 80, payment: 20,
        items: [{ count: 2, price: 600, storePrice: 250 }]
    }, false)
    expect(record.totalSum).toBe(0)
    expect(record.totalPriceDif).toBe(-100)
    expect(record.totalCount).toBe(-2)
    for (const command of ['abo', 'card', 'paid']) expect(eligibleForRefund(record, command)).toBe(false)
})

test('parcel lookup requires compact uppercase input while saving accepts spaces and lowercase z', () => {
    const { isParcelNumber } = require('./public/parcel-number')
    const save = zasilkovnaNumber => readRefund({ refundMethod: 'card', zasilkovna: '1', zasilkovnaNumber })
    expect(isParcelNumber('Z1234567890')).toBe(true)
    for (const input of ['z1234567890', 'Z 123 4567 890', ' z1 234567890 ']) {
        expect(isParcelNumber(input)).toBe(false)
        expect(save(input).zasilkovnaNumber).toBe('Z1234567890')
    }
    for (const input of ['1234567890', 'Z123456789', 'Z12345678901', 'Z123456789A', ['Z1234567890']]) {
        expect(isParcelNumber(input)).toBe(false)
        expect(save(input).error).toBeTruthy()
    }
})

test('unmatched parcel search shows a message without a list', async () => {
    const html = await ejs.renderFile('views/ret_input.ejs', {
        orders: [], searchItem: 'Z1234567890', parcelSearch: true
    })
    expect(html).not.toContain('<table>')
    expect(html).toContain('nebyla nalezena žádná vratka')
})

test('editing preselects the current return and preserves its refund fields', async () => {
    const { editValues } = require('./refunds')
    const items = ['40', '41'].map(size => ({ productId: 'ABC', size, count: 1, price: 250 }))
    const editing = editValues({
        _id: 'abc', items: [{ ...items[1] }], refundMethod: 'bank', account: '19-2000145399',
        bank: '0800', zasilkovna: true, zasilkovnaNumber: 'Z1234567890', comment: 'test', delivery: -80
    }, items)
    const html = await ejs.renderFile('views/ret_form.ejs', {
        id: 1, number: '123', items, returnedItems: [items[0]], editing, editToken: 'token',
        payment: 'Platební karta', paymentPrice: 0, delivery: '', deliveryPrice: 80
    })
    expect(html).toContain('method="POST" action="/return/abc/edit"')
    expect(html).toContain('name="item" value="1" checked')
    expect(html).not.toContain('name="item" value="0"')
    expect(html).toContain('value="bank" checked')
    expect(html).toContain('value="19-2000145399/0800"')
    expect(html).toContain('value="Z1234567890"')
    expect(html).toContain('value="test"')
    expect(html).not.toContain('Na ceste')
    for (const refundMethod of ['voucher', 'cancel', 'unclaimed']) {
        const saved = readRefund({ refundMethod, comment: 'test' })
        expect(editValues({ ...saved, items }, items)).toMatchObject({ method: refundMethod, comment: 'test' })
    }
})

test('editing updates only a matching in-transit revision and checks other returns', async () => {
    const { insertReturn } = require('./refunds')
    const editing = { _id: 'abc', date: '2026-01-01', revision: 2 }
    const item = { productId: 'A', size: '40', price: 300, count: 1, storePrice: 300 }
    const data = { order: '123', items: [item], refundMethod: 'card' }
    let previous = [], writes = 0
    const collection = {
        async createIndex() {},
        find(filter) {
            expect(filter).toEqual({ order: '123', _id: { $ne: 'abc' } })
            return { toArray: async () => previous }
        },
        async updateOne(filter, update) {
            expect(filter).toEqual({ _id: 'abc', order: '123', inTransit: true, revision: 2 })
            expect(update.$set).toMatchObject({ date: editing.date, totalSum: -300, inTransit: true })
            expect(update.$unset).toEqual({ zasilkovnaNumber: '' })
            expect(update.$inc.revision).toBe(1)
            return { matchedCount: writes++ === 0 ? 1 : 0 }
        }
    }
    expect((await insertReturn(collection, data, false, editing)).record).toBeTruthy()
    expect(await insertReturn(collection, data, false, editing)).toEqual({ stale: true })
    previous = [{ items: [item] }]
    expect(await insertReturn(collection, data, false, editing)).toEqual({ conflicts: [item] })
    expect(writes).toBe(2)
})

test('parcel numbers are unique across orders but can stay on the same return', async () => {
    const { insertReturn } = require('./refunds')
    const data = {
        order: '123', zasilkovnaNumber: 'Z1234567890', zasilkovna: true,
        items: [{ productId: 'A', size: '40', price: 250, count: 1, storePrice: 250 }]
    }
    const collection = {
        async createIndex(keys, options) {
            if (keys.zasilkovnaNumber) expect(options.unique).toBe(true)
        },
        async findOne(filter) {
            expect(filter.zasilkovnaNumber).toBe(data.zasilkovnaNumber)
            expect(filter.order).toBeUndefined()
            return filter._id?.$ne === 'original' ? null : { _id: 'original' }
        },
        find: () => ({ toArray: async () => [] }),
        updateOne: async () => ({ matchedCount: 1 })
    }
    const save = editing => insertReturn(collection, data, false, editing)
    expect(await save()).toEqual({ duplicateParcel: true })
    expect(await save({ _id: 'other' })).toEqual({ duplicateParcel: true })
    expect((await save({ _id: 'original' })).record.zasilkovnaNumber).toBe(data.zasilkovnaNumber)
    collection.findOne = async () => null
    collection.insertOne = async () => { throw Object.assign(new Error(), { code: 11000, keyPattern: { zasilkovnaNumber: 1 } }) }
    expect(await save()).toEqual({ duplicateParcel: true })
})

test('in-transit detail shows parcel and refund information with both actions together', async () => {
    const html = await ejs.renderFile('views/order.ejs', {
        _id: 'abc', isReturn: true, inTransit: true, date: '2026-01-01', order: '123',
        items: [], delivery: 0, payment: 0, totalSum: -100, refundMethod: 'bank',
        account: '123', bank: '0800', comment: 'Poznámka <test>', zasilkovnaNumber: 'Z1234567890'
    })
    expect(html).toContain('Na cestě')
    expect(html).toContain('Z 123 4567 890')
    expect(html).toContain('123/0800')
    expect(html).toContain('Poznámka &lt;test&gt;')
    const actions = html.match(/<div class="return-actions">([\s\S]*?)<\/div>/)[1]
    expect(actions).toContain('Zpátky')
    expect(actions).toContain('action="/return/abc/receive"')
    expect(actions).toContain('return confirm(')
    expect(actions).toContain('>Uložit</button>')
    expect(actions).toContain('href="/return/abc/edit">Upravit')
})

test('live parcel validation ignores stale results and clears duplicate errors', async () => {
    const { parcelValidator } = require('./public/parcel-number')
    const field = {
        value: 'z 123 4567 890', dataset: { editId: 'original' },
        setCustomValidity(error) { this.error = error }
    }
    const message = {}
    const requests = []
    const check = parcelValidator(field, message, url => new Promise(resolve => {
        requests.push({ url, respond: duplicate => resolve({ ok: true, json: () => ({ duplicate }) }) })
    }))
    const first = check()
    expect(requests[0].url).toBe('/return/check-parcel?number=Z1234567890&editId=original')
    expect(check()).toBe(first)
    field.value = 'Z1234567891'
    const second = check()
    requests[1].respond(true)
    expect(await second).toBe(true)
    expect(field.error).toContain('jiné vratce')
    expect(message.textContent).toBe(field.error)
    requests[0].respond(false)
    expect(await first).toBe(false)
    expect(field.error).toContain('jiné vratce')
    field.disabled = true
    check()
    expect(field.error).toBe('')
    field.disabled = false
    field.value = 'Z123'
    check()
    expect(field.error).toContain('10 číslic')
    field.value = ''
    check()
    expect(field.error).toBe('')
    expect(requests).toHaveLength(2)
})

test('both save buttons report duplicate parcels immediately and after a pending lookup', async () => {
    const { bindParcelWarnings } = require('./public/parcel-number')
    const buttons = ['Uložit', 'Na ceste'].map(label => ({
        label, addEventListener(type, handler) { this[type] = handler }
    }))
    const submitted = []
    const form = { querySelectorAll: () => buttons, requestSubmit: button => submitted.push(button.label) }
    let pending, valid = false, warnings = 0
    const field = { reportValidity() { if (!valid) warnings++; return valid } }
    bindParcelWarnings(form, field, () => pending)
    for (const button of buttons) {
        for (pending of [undefined, Promise.resolve(true)]) {
            let blocked = false
            button.click({ preventDefault() { blocked = true } })
            await pending
            expect(blocked).toBe(true)
        }
    }
    expect(warnings).toBe(4)
    expect(submitted).toEqual([])
    valid = true
    pending = Promise.resolve(true)
    buttons[1].click({ preventDefault() {} })
    await pending
    expect(submitted).toEqual(['Na ceste'])
})

test('adding goods and saving repeated edits applies Zásilkovna once', async () => {
    const { insertReturn } = require('./refunds')
    const collection = {
        async createIndex() {},
        find: () => ({ toArray: async () => [] }),
        async insertOne() {},
        async updateOne() { return { matchedCount: 1 } }
    }
    const item = (productId, price) => ({ productId, size: '40', price, storePrice: price, count: 1 })
    const data = { order: '123', inTransit: true, zasilkovna: true, items: [item('A', 500)] }
    const save = async editing => (await insertReturn(collection, data, false, editing)).record
    const initial = await save()
    expect(initial.totalSum).toBe(-420)
    data.items.push(item('B', 300))
    const edited = await save({ ...initial, _id: 'abc' })
    expect(edited.totalSum).toBe(-720)
    expect((await save({ ...edited, _id: 'abc' })).totalSum).toBe(-720)
    expect(data.items[0].price).toBe(500)
})

test('in-transit list links to details without edit or receipt actions', async () => {
    for (const isAdmin of [false, true]) {
        const html = await ejs.renderFile('views/ret_input.ejs', {
            orders: [], isAdmin, deleteReturnToken: 'test',
            transitReturns: [{ _id: 'abc', order: '123', inTransit: true }]
        })
        expect(html).toContain('/return-info?id=abc')
        expect(html).not.toContain('/return/abc/edit')
        expect(html).not.toContain('/return/abc/receive')
        expect(html.includes('/return/abc/delete')).toBe(isAdmin)
    }
})

test('returns show the return reference in place of the invoice', async () => {
    const returns = [{ order: '123', invoice: 'INV123', returnReference: 'VR123' }]
    const html = await ejs.renderFile('views/returns.ejs', { returns, isAdmin: false })
    expect(html).toMatch(/<th>Objednávka<\/th>\s*<th>Vratka<\/th>\s*<th>Ks<\/th>/)
    expect(html).toContain('<td>VR123</td>')
    expect(html).not.toContain('Faktura')
    expect(html).not.toContain('INV123')
})

test('online transfers use card refunds only when there is no bank account', async () => {
    const payment = 'Online bankovní převod'
    const bank = { refundMethod: 'bank' }
    for (const extra of [{}, { acc: '  ' }, { withoutForm: '1' }, { comment: 'poznámka' }]) {
        const refund = readRefund({ ...bank, ...extra }, payment)
        expect(refund.refundMethod).toBe('card')
        expect(eligibleForRefund(refund, 'card')).toBe(true)
    }
    const saved = { account: '19-2000145399', bank: '0800', refundMethod: 'bank' }
    expect(readRefund({ ...bank, acc: '19-2000145399/0800' }, payment)).toMatchObject(saved)
    expect(readRefund({ ...bank, withoutForm: '1' }, payment, { ...saved, returnReference: 'VR123' })).toMatchObject(saved)
    expect(readRefund({ ...bank, acc: '123' }, payment).error).toBeTruthy()
    for (const refundMethod of ['cancel', 'unclaimed', 'voucher', 'unknown']) {
        expect(readRefund({ refundMethod }, payment).refundMethod).not.toBe('card')
    }
    const html = await ejs.renderFile('views/ret_form.ejs', {
        id: 1, number: '1', items: [], delivery: '', deliveryPrice: 0, payment, paymentPrice: 0
    })
    expect(html).toContain('value="card" checked')
    expect(html).toContain('Bez čísla účtu')
})

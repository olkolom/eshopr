const { test, expect } = require('bun:test')
const { readRefund, eligibleForRefund } = require('./refunds')
const ejs = require('ejs')

test('return form defaults to the original payment method with both flags off', async () => {
    for (const [payment, method] of [['Platební karta', 'card'], ['Platební karta online', 'card'], ['Dobírka', 'bank']]) {
        const html = await ejs.renderFile('views/ret_form.ejs', {
            id: 1, number: '1', items: [], delivery: '', deliveryPrice: 0, payment, paymentPrice: 0
        })
        expect(html).toContain('value="' + method + '" checked')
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
    expect(rows.filter((_, i) => i % headers.length === 7)).toEqual([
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
        orders: [{ number, returnId, status: 'Vratka' }, { number }]
    })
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

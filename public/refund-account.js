// CNB modulo 11 applies separately to the prefix and account number.
function validCzechAccount(prefix, number) {
    const weights = [6, 3, 7, 9, 10, 5, 8, 4, 2, 1]
    function validPart(part) {
        const digits = part.padStart(10, '0')
        return weights.reduce((sum, weight, i) => sum + weight * Number(digits[i]), 0) % 11 === 0
    }
    return /[1-9]/.test(number) && validPart(prefix) && validPart(number)
}

function parseRefundAccount(value) {
    const input = value.trim()
    const domestic = /^(\d{1,6}-\d{1,10}|\d{1,10})\s*\/\s*(\d{4})$/.exec(input)
    if (domestic) {
        const [, account, bank] = domestic
        const [number, prefix = ''] = account.split('-').reverse()
        return validCzechAccount(prefix, number) ? { account, bank } : null
    }

    const iban = input.replace(/\s/g, '').toUpperCase()
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return null
    if (iban.startsWith('CZ')) {
        if (!/^CZ\d{22}$/.test(iban) || !validCzechAccount(iban.slice(8, 14), iban.slice(14))) return null
    }
    const check = Number(iban.slice(2, 4))
    if (check < 2 || check > 98) return null

    // ISO 13616 checksum, keeping the running remainder small.
    let remainder = 0
    for (const char of iban.slice(4) + iban.slice(0, 4)) {
        const n = parseInt(char, 36)
        remainder = (remainder * (n < 10 ? 10 : 100) + n) % 97
    }
    return remainder === 1 ? { account: iban, bank: '' } : null
}

if (typeof module !== 'undefined') module.exports = { parseRefundAccount }

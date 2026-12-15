function isParcelNumber(value) {
    return typeof value === 'string' && /^Z\d{10}$/.test(value)
}

function normalizeParcelNumber(value) {
    if (typeof value !== 'string') return null
    const number = value.replace(/\s/g, '').replace(/^z/, 'Z')
    return number === '' || isParcelNumber(number) ? number : null
}

const parcelNumberError = 'Zadejte písmeno Z a 10 číslic, například Z 123 4567 890.'

// Keep validation attached to the current input even when responses arrive out of order.
function parcelValidator(field, message, lookup = fetch) {
    let checked
    let pending
    function show(error) {
        field.setCustomValidity(error)
        message.textContent = error
    }
    return function checkParcel() {
        const number = field.disabled ? '' : normalizeParcelNumber(field.value)
        if (checked === number) return pending
        checked = number
        pending = undefined
        if (!number) {
            show(number === null ? parcelNumberError : '')
            return
        }
        show('')
        const params = new URLSearchParams({ number, editId: field.dataset.editId })
        const request = lookup('/return/check-parcel?' + params)
            .then(response => {
                if (!response.ok) throw new Error()
                return response.json()
            })
            .then(({ duplicate }) => {
                if (pending !== request) return false
                show(duplicate ? 'Toto číslo zásilky už je přiřazeno k jiné vratce.' : '')
                return true
            })
            // The save handler still verifies uniqueness if the live lookup fails.
            .catch(() => pending === request)
            .finally(() => {
                if (pending === request) pending = undefined
            })
        pending = request
        return pending
    }
}

// Show the parcel warning before other fields can take focus on either save button.
function bindParcelWarnings(form, field, checkParcel) {
    let waiting
    for (const button of form.querySelectorAll('button[type="submit"]')) {
        button.addEventListener('click', event => {
            const pending = checkParcel()
            if (!pending) {
                if (!field.reportValidity()) event.preventDefault()
                return
            }
            event.preventDefault()
            if (waiting === pending) return
            waiting = pending
            pending.then(current => {
                if (current && field.reportValidity()) form.requestSubmit(button)
            })
        })
    }
}

if (typeof module !== 'undefined') module.exports = { isParcelNumber, normalizeParcelNumber, parcelNumberError, parcelValidator, bindParcelWarnings }

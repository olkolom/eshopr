// Copy to action-prepare.js and restart the app to enable this discount.
// Edit items in place. The context also includes actionArts, actionArtsOther and specialArts.
module.exports = function prepareAction({ storeID, items }) {
    if (!['Outlet'].includes(storeID)) return

    for (const item of items) {
        if (item.count > 0) {
            item.storePrice = Math.round(100 * item.storePrice * 0.8) / 100
        }
    }
}

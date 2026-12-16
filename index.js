const { randomUUID } = require('node:crypto')
const { isParcelNumber } = require('./public/parcel-number')
const { readRefund } = require('./refunds')
const { google } = require('googleapis')
const express = require('express')
const session = require('express-session')
const MongoDBStore = require('connect-mongodb-session')(session)
const ejs = require('ejs')
const json2csv = require('json2csv')
const fs = require('fs')
const dbModule = require ('./getorders.js')
const users = require('./users.json')
const { admin } = require('googleapis/build/src/apis/admin/index.js')

const config = {
  googleClientId: process.env.GOOGLE_CLIENT_ID,
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
  googleRedirectUrl: process.env.GOOGLE_REDIRECT_URL,
  sessionSecret: process.env.SESSION_SECRET,
  port: process.env.PORT,
  mongoUri: process.env.MONGO_URI,
  eshopUri: process.env.ESHOP_URI,
  url: process.env.URL,
  adminUsers: process.env.ADMIN_USERS ? process.env.ADMIN_USERS.split(',') : [],
  firm: {
    name: process.env.FIRM_NAME,
    account: process.env.FIRM_ACCOUNT,
    bank: process.env.FIRM_BANK,
    web: process.env.FIRM_WEB,
  },
}

const app = express()

const dataSource = dbModule.init(config.mongoUri)

const sessionStore = new MongoDBStore({
  uri: config.mongoUri,
  databaseName: 'pmg',
  collection: 'sessions',
})

app.set('views', './views')
app.set('view engine', 'ejs')

app.use('/public', express.static('public'))

const cookieSet = { maxAge: 43200000 }
if (config.url !== undefined) {
  app.set('trust proxy', 1)
  cookieSet.secure = true
}

app.use(session({
  secret: config.sessionSecret,
  resave: false,
  saveUninitialized: true,
  store: sessionStore,
  cookie: cookieSet,
}))

const auth = new google.auth.OAuth2(
  config.googleClientId,
  config.googleClientSecret,
  config.googleRedirectUrl
)

app.get('/auth', (req, res) => {
  const code = req.query.code
  if (code) { 
    return auth.getToken(code)
    .then(data => {
      auth.setCredentials(data.tokens)
      const oauth2 = google.oauth2({ version: 'v2', auth })
      oauth2.userinfo.get()
      .then(userinfo => {
        let date = new Date()
        let loginTime = date.toISOString()
        if (users.allowedUsers.includes(userinfo.data.email)) {
          req.session.isAuthed = true
          req.session.user = userinfo.data.email
          req.session.loginTime = loginTime
          console.log(`${userinfo.data.email} have logged in at ${loginTime}`)
          res.redirect('/')
        } else {
          console.log(`${userinfo.data.email} have tried to log in at ${loginTime}`)
          res.send('Nepovolený přístup')
        }
      })
    })
    .catch(() => res.send('Something went wrong'))
  }
  const connectionUrl = auth.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: 'https://www.googleapis.com/auth/userinfo.email'
    })
  console.log(`Login attempt: ip ${req.ip} ${req.get('sec-ch-ua-platform')}`)
  res.redirect(connectionUrl)
})

app.use((req, res, next) => req.session.isAuthed ? next() : res.redirect('/auth'))

var dataProcessing = false
app.get('/refresh', async (req, res, next)=> {
  console.log(req.session.user, 'Processing data...')
  if (dataProcessing === true) {return next()}
  dataProcessing = true
  req.session.data = await dataSource.getOrdersData(config.eshopUri)
  req.session.data.stores = users[req.session.user];
  dataProcessing = false;
  res.redirect('/')
})
app.get('/refresh', async (req, res)=> {res.send('Double click')})

app.use((req, res, next) => (req.session.data !== undefined) ? next() : res.redirect('/refresh'))

app.get("/", (req, res)=> {
  res.render('index', {...req.session.data, user: req.session.user } )
})

app.get("/products", (req, res)=> {
  if (req.query.action === undefined && req.query.item === undefined)
    { 
      if (req.query.sort === "1") {
        req.session.data.sort = !req.session.data.sort;
        const { productList } = req.session.data;
        const prodListShort = [];
        const newProdList = [];
        if (req.session.data.sort) {
          productList.forEach((item, index) => prodListShort.push(item.productId + item.size + "#" + index));
          prodListShort.sort();
          prodListShort.forEach(i => newProdList.push(productList[i.split("#")[1]]));
        } else {
          productList.forEach((item, index) => prodListShort.push(item.orderId + "#" + index));
          prodListShort.sort();
          prodListShort.forEach(i => newProdList.unshift(productList[i.split("#")[1]]));
        };
        req.session.data.productList = newProdList;
      }
      return res.render('products', req.session.data) 
    }
  if (req.query.action !== undefined) {
    let action = req.query.action.split('_')
    let type = action[0]
    let itemIndex = parseInt(action[1],10)
    let index = req.session.data.productList.findIndex(item => item.index === itemIndex)
    req.session.data.productList[index].action = type
    return res.render('products', req.session.data )
  }
  dataSource.getItem(req.query.item).then( item => {
    if (item !== null) {
      let reversedIndex = req.session.data.productList.slice().reverse().findIndex(product => (
        product.productId === item.model 
        && product.size == item.size 
        && product.action === 'n'
        && product.sale
        && product.storeID === users[req.session.user][0]
      ))
      if (reversedIndex !== -1) {
        const index = req.session.data.productList.length -1 -reversedIndex
        req.session.data.productList[index].action = 'p'
      }
    }
    res.render('products', req.session.data)
  })  
})

app.get("/order", (req, res)=> {
  if (req.query.orderid === undefined) { return res.redirect('/') }
  dataSource.getOrder(req.query.orderid).then(orderData => res.render('order', orderData))
})

app.get("/sell", (req, res)=> {
  if (req.query.id === undefined) { return res.redirect('/') };
  const storeID = req.query.id;
  const user = req.session.user;
  const items = req.session.data.productList.filter( item => item.action == 'p' && item.storeID == storeID );
  if (items.length !== 0) { 
    dataSource
    .saveSale(items, storeID, user)
    .then(saleSaved => saleSaved ? res.redirect(`/sales?id=${storeID}`) : res.redirect('/products'));
  } else res.redirect('/products');
});

app.get("/sales", (req, res)=> {
  if (req.query.id === undefined) { return res.redirect('/') };
  const date = req.query.date ? req.query.date : new Date().toISOString().slice(0,10);
  dataSource.getSales(req.query.id, date).then(salesData => res.render('sales', salesData));
})

app.get("/ean", (req, res)=> {
  if (req.query.id === undefined) { return res.redirect('/') };
  dataSource.getEan(req.query.id).then(salesData => res.render('ean', salesData))
})

app.get("/return-info", (req, res, next) => {
  dataSource.getReturn(req.query.id).then(ret => {
    if (!ret) return res.status(404).send('Vratka nenalezena')
    if (ret.inTransit) req.session.receiveToken ??= randomUUID()
    res.render('order', { ...ret, isReturn: true, searchItem: req.query.item, receiveToken: req.session.receiveToken })
  }).catch(next)
})

app.get('/return/check-parcel', async (req, res, next) => {
  const { number, editId } = req.query
  if (!isParcelNumber(number)) return res.sendStatus(400)
  try {
    const match = await dataSource.getReturnByParcel(number)
    res.set('Cache-Control', 'no-store').json({ duplicate: !!match && String(match._id) !== editId })
  } catch (error) {
    next(error)
  }
})

app.get("/return", async (req, res, next) => {
  try {
    const { item, orderid } = req.query
    if (item === undefined && orderid && !isNaN(parseInt(orderid))) {
      return res.render('ret_form', await dataSource.getReturnForm(orderid))
    }
    if (isParcelNumber(item)) {
      const match = await dataSource.getReturnByParcel(item)
      if (match) return res.redirect('/return-info?id=' + match._id)
      return res.render('ret_input', { orders: [], searchItem: item, parcelSearch: true })
    }
    const isAdmin = config.adminUsers.includes(req.session.user)
    if (isAdmin) req.session.deleteReturnToken ??= randomUUID()
    const [movement, transitReturns] = await Promise.all([
      item === undefined ? { orders: [] } : dataSource.getOrdersByItem(item),
      dataSource.getTransitReturns()
    ])
    res.render('ret_input', {
      ...movement, searchItem: item, isAdmin, transitReturns,
      deleteReturnToken: req.session.deleteReturnToken
    })
  } catch (error) {
    next(error)
  }
})

app.post('/return/:id/receive', express.urlencoded({ extended: false }), async (req, res, next) => {
  if (!req.session.receiveToken || req.body?.token !== req.session.receiveToken) {
    return res.status(403).send('Nepovolený přístup')
  }
  try {
    const received = await dataSource.receiveTransitReturn(
      req.params.id, Number(req.body.revision), req.session.data.productList
    )
    if (!received) return res.status(409).send('Vratka se změnila nebo už není na cestě. Otevřete ji prosím znovu.')
    res.redirect(303, '/returns')
  } catch (error) {
    next(error)
  }
})

app.post('/return/:id/delete', express.urlencoded({ extended: false }), async (req, res, next) => {
  if (!config.adminUsers.includes(req.session.user) || !req.session.deleteReturnToken ||
      req.body?.token !== req.session.deleteReturnToken) {
    return res.status(403).send('Nepovolený přístup')
  }
  try {
    const deleted = await dataSource.deleteTransitReturn(req.params.id)
    if (!deleted) return res.status(404).send('Vratka na cestě nenalezena')
    res.redirect(303, '/return')
  } catch (error) {
    next(error)
  }
})

app.get('/return/:id/edit', async (req, res, next) => {
  try {
    const data = await dataSource.getReturnForm(undefined, req.params.id)
    if (!data) return res.status(404).send('Vratka na cestě nenalezena')
    req.session.editReturnToken ??= randomUUID()
    res.render('ret_form', { ...data, editToken: req.session.editReturnToken })
  } catch (error) {
    next(error)
  }
})

app.get('/retsave', saveReturnForm)
app.post('/return/:id/edit', express.urlencoded({ extended: false }), saveReturnForm)

async function saveReturnForm(req, res, next) {
  const editId = req.params.id
  const input = editId ? req.body : req.query
  if (editId && (!req.session.editReturnToken || input?.token !== req.session.editReturnToken)) {
    return res.status(403).send('Nepovolený přístup')
  }
  if (!editId && typeof input.order !== 'string') return res.redirect('/return')
  try {
    const data = await dataSource.getReturnForm(input.order, editId)
    if (!data) return res.status(404).send('Vratka na cestě nenalezena')
    const { editing, items, returnedItems } = data
    const stale = () => res.status(409).send('Vratka se změnila. Otevřete ji prosím znovu.')
    if (editing && input.revision !== String(editing.revision ?? 0)) return stale()
    const unclaimed = input.refundMethod === 'unclaimed'
    const indices = unclaimed
      ? items.flatMap((item, i) => returnedItems.includes(item) ? [] : [String(i)])
      : [input.item].flat()
    const form = { ...data, editToken: req.session.editReturnToken }
    if (!indices.length || indices.some(i => typeof i !== 'string' || !/^(0|[1-9]\d*)$/.test(i) || !items[i])) {
      return res.status(400).render('ret_form', { ...form, goodsError: true })
    }
    const refund = readRefund(input)
    if (refund.error) return res.status(400).send(refund.error)
    if (editing?.returnReference && editing.account && refund.withoutForm && refund.refundMethod === 'bank') {
      refund.account = editing.account
      refund.bank = editing.bank
    }
    const result = await dataSource.saveReturn({
      order: editing ? editing.order : input.order,
      ...refund,
      inTransit: !!editing || input.inTransit === 'true',
      delivery: unclaimed || input.delivery ? data.deliveryPrice : 0,
      payment: unclaimed || input.payment ? data.paymentPrice : 0,
      items: [...new Set(indices)].map(i => items[i])
    }, data.skOrder, editing)
    if (result.duplicateParcel) {
      return res.status(409).render('ret_form', {
        ...form, duplicateParcel: true,
        draft: {
          ...refund, method: refund.refundMethod, acc: input.acc,
          delivery: input.delivery, payment: input.payment,
          selected: new Set(indices.map(i => items[i]))
        }
      })
    }
    if (result.stale) return stale()
    if (result.conflicts) {
      return res.status(409).render('ret_form', {
        ...form, conflicts: result.conflicts, returnedItems: [...returnedItems, ...result.conflicts]
      })
    }
    if (editing) return res.redirect(303, '/return-info?id=' + editing._id)
    res.redirect(result.record.inTransit ? '/return' : '/returns')
  } catch (error) {
    next(error)
  }
}

app.get("/returns", (req, res)=> {
  const isAdmin = config.adminUsers.includes(req.session.user)
  if (req.query.orderid !== undefined ) {}
  else dataSource.getReturns().then(data => res.render('returns', {...data, isAdmin, isReady: false}))
})

app.get("/ppl", (req, res, next)=> {
  const csvParser = new json2csv.Parser({
    fields: ['vs','jmeno','telefon','email','ulice','mesto','psc','zeme','dobirka','poznamka', 'services'],
    delimiter: ';',
  })
  if (req.query.ord !== undefined ) {
    let orderNumbers
    Array.isArray(req.query.ord) ? orderNumbers=req.query.ord : orderNumbers=[req.query.ord]
    const ordersPPL = []
    orderNumbers.forEach(orderNumber => {
      let order = req.session.data.ordersList.find(item => item.id == orderNumber)
      ordersPPL.push(order.pplData)
    })
    const csv = csvParser.parse(ordersPPL)
    const file = __dirname + '/public/ppl.csv'
    fs.writeFile(file, csv, err => {
        if (err) next(err)
        res.download(file)
    })
  } else res.redirect("/")
})

app.get("/abo", (req, res, next)=> {
  if (!config.adminUsers.includes(req.session.user)) return res.redirect("/");
  const type = req.query.type === "card" ? "card" : "abo";
  const other = !req.query.type && !req.query.save ? "list" : type;
  const command = req.query.save === "true" ? "paid" : other;
  dataSource.getReturns(command).then(data => {
    if (command === "card") {
      const header = ['Comgate ID', 'Refundovana castka']
      const cardData = [header]
      data.forEach(ret => {
        if (ret.pGateId && ret.totalSum !== 0) {
          cardData.push([ret.pGateId, ret.totalSum * -1])
        }
      })
      if (cardData.length > 1) {
        const csvData = cardData.map(row => row.join(';')).join('\n')
        res.setHeader('Content-Disposition', 'attachment; filename="card_refund.csv"')
        res.setHeader('Content-Type', 'text/plain')
        return res.send(Buffer.from(csvData, 'utf-8'))
      } else {
        return res.send('Žádné platby kartou k refundaci')
      }
    }
    if (command === "abo") {
      const firm = config.firm
      const date = new Date()
      const aboDate = ('' + date.getDate()).padStart(2, '0') + ('' + (date.getMonth() + 1)).padStart(2, '0') + ('' + date.getFullYear()).slice(-2)
      const aboData = ['UHL1' + aboDate + firm.name.padEnd(20,' ') + ''.padEnd(28,'0')]
      aboData.push('1 1501 000000 ' + firm.bank.padStart(4,'0'))
      let totalAboSum = 0;
      const aboPayments = []
      data.forEach( item => {
          const [prefix, accountNumber] = item.account.split('-').length === 2 ? item.account.split('-') : ["0", item.account]
          const aboAccount = [prefix.padStart(6, '0'), accountNumber.padStart(10, '0')].join('-')
          totalAboSum -= item.totalSum
          const aboAmount = (item.totalSum * -100).toFixed(0).toString().padStart(12, '0')
          const aboVS = item.vs.toString().padStart(10, '0')
          const aboBank = item.bank.padStart(6, '0').padEnd(10, '0')
          aboPayments.push([aboAccount, aboAmount, aboVS, aboBank, '0000000000', 'AV:' + firm.web].join(' '))

      })
      const [prefix, accountNumber] = firm.account.split('-').length === 2 ? firm.account.split('-') : ["0", firm.account]
      const firmAboAccount = [prefix.padStart(6, '0'), accountNumber.padStart(10, '0')].join('-')
      aboData.push(['2 ' + firmAboAccount, (totalAboSum * 100).toFixed(0).toString().padStart(14, '0'), aboDate].join(' '))
      aboData.push(...aboPayments)
      aboData.push('3 +')
      aboData.push('5 +')
      if (aboData.length > 1) {
        const csvData = aboData.join('\n')
        res.setHeader('Content-Disposition', 'attachment; filename="bank_refund.kpc"')
        res.setHeader('Content-Type', 'text/plain')
        return res.send(Buffer.from(csvData, 'utf-8'))
      } else {
        return res.send('Žádné platby na bankovní účet k refundaci')
      }
    }
    if (command === 'paid') return res.redirect('/abo')
    return res.render('returns', {...data, isAdmin: true, isReady: true})
  })
});

app.listen(config.port, () => {
  console.log(`App running at http://localhost:${config.port}`)
  require("./gmail").startGmail()
})

const log = message => console.log(new Date().toISOString(), '[Gmail]', message)

// STATUS reads counters without selecting the folder or fetching any messages.
async function checkMailbox(client, label, visit) {
  client.on('error', () => client.close())
  try {
    await client.connect()
    const { messages, unseen } = await client.status(label, { messages: true, unseen: true })
    if (!Number.isInteger(messages) || !Number.isInteger(unseen) || unseen < 0 || unseen > messages) {
      throw new Error('Invalid mailbox counts')
    }
    if (visit && messages) await visit()
    await client.logout()
    return { total: messages, unread: unseen, read: messages - unseen }
  } finally {
    client.close()
  }
}

// Call with a UID from the currently locked source mailbox. The processor
// returns true only after the return has been saved successfully.
async function processMessage(client, label, uid, saveReturn) {
  if (!Number.isSafeInteger(uid) || uid < 1 || client.mailbox?.path !== label ||
      client.mailbox.readOnly || !client.capabilities.has('X-GM-EXT-1')) {
    throw new Error('Invalid Gmail mailbox or UID')
  }
  if (await saveReturn(uid) !== true) return false

  // Add first so a failed STORE never leaves the message without either label.
  const options = { uid: true, useLabels: true }
  if (!await client.messageFlagsAdd(uid, [label + '/processed'], options)) {
    throw new Error('Could not add processed label')
  }
  return true
}

// Gmail omits the selected mailbox from X-GM-LABELS. Remove the source
// from the destination mailbox, resolving each stable Gmail ID to its new UID.
async function clearSourceLabels(client, label, ids) {
  if (!ids.length) return 0
  const lock = await client.getMailboxLock(label + '/processed')
  let failed = 0
  try {
    for (const emailId of ids) {
      try {
        const matches = await client.search({ emailId }, { uid: true })
        if (matches.length !== 1) throw new Error('Missing processed message')
        const uid = matches[0]
        if (!await client.messageFlagsRemove(uid, [label], { uid: true, useLabels: true })) {
          throw new Error('Could not remove source label')
        }
        const result = await client.fetchOne(uid, { labels: true, emailId: true }, { uid: true })
        if (result.emailId !== emailId || result.labels.has(label)) failed++
      } catch {
        failed++
      }
    }
  } finally {
    lock.release()
  }
  return failed
}

async function scanMailbox(client, label, write, apply) {
  const { parseMessage } = require('./gmail-returns')
  const lock = await client.getMailboxLock(label, { readOnly: !write })
  const processed = []
  const stats = { create: 0, update: 0, duplicate: 0, review: 0, failed: 0 }
  try {
    const queue = []
    // Finish FETCH before issuing STORE commands on this connection.
    for await (const { uid, source, labels, emailId } of client.fetch('1:*', {
      source: true, uid: true, labels: true, emailId: true
    })) {
      if (!emailId || !labels) {
        stats.failed++
        continue
      }
      if (labels.has(label + '/processed')) {
        processed.push(emailId)
        stats.duplicate++
        continue
      }
      try {
        const message = await parseMessage(source)
        if (message) queue.push({ uid, emailId, message })
        else stats.review++
      } catch {
        stats.failed++
      }
    }
    queue.sort((a, b) => Number(!!b.message.returnReference) - Number(!!a.message.returnReference))
    for (const { uid, emailId, message } of queue) {
      try {
        const run = async () => {
          const action = await apply(message)
          stats[action]++
          return ['create', 'update', 'duplicate'].includes(action)
        }
        if (!write) await run()
        else if (await processMessage(client, label, uid, run)) processed.push(emailId)
      } catch {
        stats.failed++
      }
    }
  } finally {
    lock.release()
  }
  if (write) stats.failed += await clearSourceLabels(client, label, processed)
  return stats
}

async function importMailbox(client, label, env) {
  if (!env.MONGO_URI) return log('Chybí MONGO_URI, import přeskočen.')
  const { MongoClient } = require('mongodb')
  const { importer } = require('./gmail-returns')
  const write = env.GMAIL_IMPORT_ENABLED === 'true'
  const mongo = new MongoClient(env.MONGO_URI, { serverSelectionTimeoutMS: 10000 })
  try {
    await mongo.connect()
    const stats = await scanMailbox(client, label, write, importer(mongo.db('pmg'), write))
    log((write ? 'Import' : 'Náhled') + ' ' + JSON.stringify(stats))
  } finally {
    await mongo.close()
  }
}

function repeat(task, delay, failure) {
  let stopped = false
  let timer
  async function run() {
    try {
      await task()
    } catch {
      log(failure)
    }
    if (!stopped) timer = setTimeout(run, delay)
  }
  run()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

function startGmail(env = process.env, spawn = Bun.spawn) {
  if (env.GMAIL_ENABLED !== 'true') return
  const minutes = Number(env.GMAIL_INTERVAL_MINUTES || 5)
  if (!env.GMAIL_USER || !env.GMAIL_APP_PASSWORD || !Number.isInteger(minutes) ||
      minutes < 1 || minutes * 60000 > 2147483647) {
    log('Chybí přihlašovací údaje nebo je neplatný interval. Kontrola je vypnutá.')
    return
  }
  let child
  const cancel = repeat(async () => {
    child = spawn([process.execPath, '--no-env-file', __filename], {
      stdout: 'inherit', stderr: 'ignore',
      env: {
        MONGO_URI: env.MONGO_URI || '',
        GMAIL_IMPORT_ENABLED: String(env.GMAIL_IMPORT_ENABLED === 'true'),
        GMAIL_USER: env.GMAIL_USER,
        GMAIL_APP_PASSWORD: env.GMAIL_APP_PASSWORD,
        GMAIL_LABEL: env.GMAIL_LABEL || 'app',
        GMAIL_INTERVAL_MINUTES: String(minutes)
      }
    })
    await child.exited
    child = undefined
    log('Proces skončil. Spustí se znovu za 5 minut.')
  }, 300000, 'Proces nelze spustit. Další pokus za 5 minut.')

  const shutdown = () => process.exit(0)
  function stop() {
    process.off('exit', stop)
    process.off('SIGINT', shutdown)
    process.off('SIGTERM', shutdown)
    cancel()
    child?.kill()
  }
  process.once('exit', stop)
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, shutdown)
  }
  return stop
}

if (import.meta.main) {
  const { ImapFlow } = require('imapflow')
  const env = process.env
  const parent = process.ppid
  setInterval(() => {
    if (process.ppid !== parent) process.exit(0)
  }, 5000)
  repeat(async () => {
    const watchdog = setTimeout(() => process.exit(1), 90000)
    try {
      const client = new ImapFlow({
        host: 'imap.gmail.com', port: 993, secure: true, logger: false,
        auth: { user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD },
        connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000
      })
      const label = env.GMAIL_LABEL || 'app'
      const counts = await checkMailbox(client, label, () => importMailbox(client, label, env))
      log(`Celkem: ${counts.total}, nepřečtené: ${counts.unread}, přečtené: ${counts.read}`)
    } finally {
      clearTimeout(watchdog)
    }
  }, Number(env.GMAIL_INTERVAL_MINUTES || 5) * 60000, 'Kontrola selhala. Zkontrolujte připojení, přihlášení a štítek.')
}

module.exports = { clearSourceLabels, scanMailbox, startGmail, checkMailbox, processMessage, repeat }

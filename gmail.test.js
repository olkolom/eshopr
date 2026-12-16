const { test, expect, mock, jest } = require('bun:test')
const { clearSourceLabels, startGmail, checkMailbox, processMessage, repeat } = require('./gmail')

function mailbox(counts) {
  return {
    on: mock(), connect: mock(), status: mock(() => counts),
    logout: mock(), close: mock()
  }
}

test('reads only STATUS for the configured label, including an empty mailbox', async () => {
  for (const messages of [0, 12]) {
    const client = mailbox({ messages, unseen: messages / 3 })
    expect(await checkMailbox(client, 'app')).toEqual({
      total: messages, unread: messages / 3, read: messages * 2 / 3
    })
    expect(client.status).toHaveBeenCalledWith('app', { messages: true, unseen: true })
    expect(client.logout).toHaveBeenCalledTimes(1)
    expect(client.close).toHaveBeenCalledTimes(1)
  }
})

test('closes on authentication failure, disconnect or missing label', async () => {
  for (const stage of ['connect', 'status', 'missing']) {
    const client = mailbox(false)
    if (stage !== 'missing') client[stage] = async () => { throw Error(stage) }
    await expect(checkMailbox(client, 'app')).rejects.toThrow()
    expect(client.close).toHaveBeenCalledTimes(1)
  }
})

test('disabled or missing credentials never start a process', () => {
  const spawn = mock()
  startGmail({}, spawn)
  startGmail({ GMAIL_ENABLED: 'true' }, spawn)
  expect(spawn).not.toHaveBeenCalled()
})

test('waits five minutes after failure without overlapping a pending check', async () => {
  jest.useFakeTimers()
  try {
    const pending = Promise.withResolvers()
    const task = mock(() => pending.promise)
    const stop = repeat(task, 300000, 'test')
    jest.advanceTimersByTime(600000)
    expect(task).toHaveBeenCalledTimes(1)
    pending.reject(Error())
    await Promise.resolve()
    await Promise.resolve()
    jest.advanceTimersByTime(299999)
    expect(task).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(1)
    expect(task).toHaveBeenCalledTimes(2)
    stop()
    await Promise.resolve()
    await Promise.resolve()
  } finally {
    jest.useRealTimers()
  }
})

test('restarts crashed worker and stops on shutdown', async () => {
  jest.useFakeTimers()
  try {
    const kill = mock()
    const spawn = mock(() => ({ exited: new Promise(() => {}), kill }))
      .mockReturnValueOnce({ exited: Promise.resolve(1), kill })
    const stop = startGmail({ GMAIL_ENABLED: 'true', GMAIL_USER: 'test', GMAIL_APP_PASSWORD: 'fake' }, spawn)
    expect(spawn).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    await Promise.resolve()
    jest.advanceTimersByTime(300000)
    expect(spawn).toHaveBeenCalledTimes(2)
    stop()
    expect(kill).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    await Promise.resolve()
    jest.advanceTimersByTime(300000)
    expect(spawn).toHaveBeenCalledTimes(2)
  } finally {
    jest.useRealTimers()
  }
})

test('only a successful save replaces app with app/processed and preserves unrelated labels', async () => {
  const labels = new Set(['app', 'customer', '\\Inbox'])
  const client = {
    mailbox: { path: 'app' },
    capabilities: new Set(['X-GM-EXT-1']),
    messageFlagsAdd: mock((uid, [label]) => !!labels.add(label)),
    getMailboxLock: mock(() => ({ release() {} })),
    search: mock(() => [77]),
    fetchOne: mock(() => ({ emailId: '123', labels })),
    messageFlagsRemove: mock((uid, [label]) => labels.delete(label))
  }
  const run = save => processMessage(client, 'app', 42, save)
  expect(await run(() => false)).toBe(false)
  await expect(run(async () => { throw Error('save failed') })).rejects.toThrow()
  expect(client.messageFlagsAdd).not.toHaveBeenCalled()
  client.messageFlagsAdd.mockReturnValueOnce(false)
  await expect(run(() => true)).rejects.toThrow()
  expect(client.messageFlagsRemove).not.toHaveBeenCalled()
  expect(await run(() => true)).toBe(true)
  const options = { uid: true, useLabels: true }
  expect(client.messageFlagsAdd).toHaveBeenCalledWith(42, ['app/processed'], options)
  client.messageFlagsRemove.mockReturnValueOnce(true)
  expect(await clearSourceLabels(client, 'app', ['123'])).toBe(1)
  expect(await clearSourceLabels(client, 'app', ['123'])).toBe(0)
  expect(client.getMailboxLock).toHaveBeenCalledWith('app/processed')
  expect(client.messageFlagsRemove).toHaveBeenCalledWith(77, ['app'], options)
  expect([...labels]).toEqual(['customer', '\\Inbox', 'app/processed'])
})

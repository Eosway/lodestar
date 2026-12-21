import { describe, expect, it } from 'vitest'

import { entriesPage, makeClient } from '../support/unit/support.js'

import { attachOldScreen, controlStreams, visibleScreen } from '../support/unit/w6.js'

describe('W6 N9 pagination guards', () => {
  it.each([
    [1, 1],
    [2, 1],
  ])('stops with HTTP_ERROR and preserves the old screen when N9 cursor moves from %i to %i', async (firstCursor, repeatedCursor) => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = await attachOldScreen(mock, streams)
    const before = visibleScreen(task)
    mock.listConversationItems.mockClear()
    mock.listConversationItems.mockImplementation(async (_conversationId, query = {}) =>
      entriesPage([], query.afterSeq === undefined ? firstCursor : repeatedCursor)
    )

    await task.restoreConversation('conv-loop', { resume: false })

    expect(task.error.value).toMatchObject({ code: 'HTTP_ERROR' })
    expect(mock.listConversationItems).toHaveBeenCalledTimes(2)
    expect(visibleScreen(task)).toEqual(before)
  })

  it('stops after 50 N9 pages with HTTP_ERROR and preserves the old screen', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = await attachOldScreen(mock, streams)
    const before = visibleScreen(task)
    mock.listConversationItems.mockClear()
    mock.listConversationItems.mockImplementation(async (_conversationId, query = {}) => entriesPage([], (query.afterSeq ?? 0) + 1))

    await task.restoreConversation('conv-long', { resume: false })

    expect(task.error.value).toMatchObject({ code: 'HTTP_ERROR' })
    expect(mock.listConversationItems).toHaveBeenCalledTimes(50)
    expect(mock.listConversationItems.mock.calls.at(-1)?.[1]).toEqual({ afterSeq: 49, limit: 100 })
    expect(visibleScreen(task)).toEqual(before)
  })
})

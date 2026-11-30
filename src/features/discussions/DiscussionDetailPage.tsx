// Discussion detail, rendered as a chat:
// – newest messages at the bottom, composer pinned to the bottom of the pane
// – only the newest page (~20 posts) is loaded first, older pages load when the
//   user scrolls up and the reading position is preserved while they prepend
// – one date divider per day, one separator between messages

import { createEffect, createMemo, createSignal, ErrorBoundary, For, onCleanup, Show } from 'solid-js'
import { useNavigate, useParams } from '@solidjs/router'
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/solid-query'
import {
  createDiscussionPost,
  getDiscussionPosts,
  type DiscussionPage,
  type DiscussionPost
} from '../../lib/api'
import { queryKeys } from '../../lib/queryClient'
import { useAuth } from '../../lib/auth'
import { useCommonCaptions } from '../../lib/captions'
import { tr } from '../../lib/i18n'
import { parseApiDate } from '../../lib/date-filters'
import { getLocale } from '../../lib/prefs'
import { ICONS } from '../../lib/icons'
import { markDiscussionRead } from '../notifications/useNotifications'
import ChatMessage from './ChatMessage'

// The API is newest-first: page 1 holds the *newest* posts (descending order) and the
// last page the oldest, so the chat starts at page 1 and loads page 2, 3… for history.
const MAX_COMPOSER_HEIGHT = 120

const BBCODE_BUTTONS = [
  { tag: 'b', icon: 'bold', title: 'Tučně' },
  { tag: 'i', icon: 'italic', title: 'Kurzíva' },
  { tag: 'u', icon: 'underline', title: 'Podtržení' },
  { tag: 'url', icon: 'link', title: 'Odkaz' },
  { tag: 'quote', icon: 'quote', title: 'Citace' },
  { tag: 'code', icon: 'code', title: 'Kód' },
  { tag: 'list', icon: 'list', title: 'Seznam' }
]

type ChatItem =
  | { type: 'day'; key: string; label: string }
  | { type: 'post'; key: string; post: DiscussionPost; grouped: boolean }

const dayStart = (date: Date): number =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()

function dayLabel(date: Date): string {
  const today = new Date()
  const diffDays = Math.round((dayStart(today) - dayStart(date)) / 86_400_000)
  if (diffDays === 0) return tr('Dnes')
  if (diffDays === 1) return tr('Včera')
  return date.toLocaleDateString(
    getLocale(),
    date.getFullYear() === today.getFullYear()
      ? { weekday: 'long', day: 'numeric', month: 'long' }
      : { day: 'numeric', month: 'numeric', year: 'numeric' }
  )
}

const postedAt = (post: DiscussionPost): Date => parseApiDate(post.createdAt)

// Posts whose author account was deleted come back with `createdBy: null` (only
// `userName`). Give each unknown author a unique grouping key so unrelated system
// posts are never merged into one avatar-less block.
const authorKey = (post: DiscussionPost): string =>
  post.createdById === null ? `unknown-${post.id}` : `user-${post.createdById}`

// Group consecutive posts by the same author when they are close in time, the way
// chat threads do, so a burst of messages does not repeat the avatar every line.
const GROUPING_WINDOW_MS = 5 * 60 * 1000

function toChatItems(posts: DiscussionPost[]): ChatItem[] {
  const items: ChatItem[] = []
  let previous: DiscussionPost | undefined

  for (const post of posts) {
    const date = postedAt(post)
    const dayKey = `day-${date.toDateString()}`
    if (!items.some(item => item.type === 'day' && item.key === dayKey)) {
      items.push({ type: 'day', key: dayKey, label: dayLabel(date) })
      previous = undefined
    }

    const grouped =
      previous !== undefined &&
      authorKey(previous) === authorKey(post) &&
      date.getTime() - postedAt(previous).getTime() < GROUPING_WINDOW_MS

    items.push({ type: 'post', key: `post-${post.id}`, post, grouped })
    previous = post
  }

  return items
}

function Loading() {
  return (
    <div class="flex items-center justify-center h-64">
      <div class="flex flex-col items-center gap-4">
        <span class="icon icon-lg text-primary animate-spin" innerHTML={ICONS['spinner']} />
        <p class="text-muted">{tr('Načítání…')}</p>
      </div>
    </div>
  )
}

type ChatCache = { pages: DiscussionPage[]; pageParams: number[] }

export default function DiscussionDetailPage() {
  const params = useParams()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const auth = useAuth()
  const { tDiscussions } = useCommonCaptions()

  const meId = () => auth().user?.id ?? null

  const discussionId = () => parseInt(params['id'] ?? '0', 10)
  const chatKey = () => queryKeys.discussionChat(discussionId())

  const [newPost, setNewPost] = createSignal('')
  const [scroller, setScroller] = createSignal<HTMLDivElement>()
  const [content, setContent] = createSignal<HTMLDivElement>()
  const [atBottom, setAtBottom] = createSignal(true)
  let textareaEl: HTMLTextAreaElement | undefined

  // ---------- data ----------

  // The API is newest-first: page 1 holds the newest ~20 posts (descending) and the
  // last page the oldest. So the chat starts at page 1 and walks forward for history.
  const postsQuery = useInfiniteQuery<
    DiscussionPage,
    Error,
    { pages: DiscussionPage[]; pageParams: number[] },
    readonly unknown[],
    number
  >(() => ({
    queryKey: chatKey(),
    queryFn: ({ pageParam }) => getDiscussionPosts(discussionId(), 'bb', pageParam),
    initialPageParam: 1,
    getNextPageParam: (lastPage, _pages, lastPageParam: number) =>
      lastPageParam < (lastPage.paging.numberOfPages || 1) ? lastPageParam + 1 : undefined,
    enabled: discussionId() > 0,
    staleTime: 1000 * 15
  }))

  const pages = () => postsQuery.data?.pages ?? []
  const discussion = () => pages()[0]?.discussion

  const messages = createMemo<DiscussionPost[]>(() => {
    const seen = new Set<number>()
    const all: DiscussionPost[] = []
    // pages[0] is the newest page, so walk backwards to render oldest first.
    for (const page of [...pages()].reverse()) {
      for (const post of page.posts) {
        if (seen.has(post.id)) continue
        seen.add(post.id)
        all.push(post)
      }
    }
    return all.sort((a, b) => postedAt(a).getTime() - postedAt(b).getTime())
  })

  const items = createMemo(() => toChatItems(messages()))

  // Opening the conversation counts as reading it: the unread badge disappears from the
  // list (and the bell / nav) immediately, while the server confirms in the background.
  let clearedDiscussionId: number | null = null
  createEffect(() => {
    const info = discussion()
    if (!info || clearedDiscussionId === info.id) return
    clearedDiscussionId = info.id
    markDiscussionRead(info.id)
    void queryClient.invalidateQueries({ queryKey: queryKeys.discussionsWithNew() })
  })

  // ---------- scrolling ----------

  // Height of the scroll pane before older posts were prepended; restoring
  // `scrollHeight - anchor` afterwards keeps the reader where they were.
  let pendingAnchor: number | null = null
  let lastSeenId: number | undefined

  const scrollToBottom = (smooth = false) => {
    const el = scroller()
    if (!el) return
    if (smooth) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    else el.scrollTop = el.scrollHeight
    setAtBottom(true)
  }

  const loadOlder = (force = false) => {
    const el = scroller()
    if (!el) return
    if (!postsQuery.hasNextPage || postsQuery.isFetchingNextPage) return
    // Forced = scrolled to the top; otherwise only when the pane has no overflow.
    if (!force && el.scrollHeight > el.clientHeight + 8) return
    pendingAnchor = el.scrollHeight
    void postsQuery.fetchNextPage()
  }

  const handleScroll = () => {
    const el = scroller()
    if (!el) return
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 64)
    if (el.scrollTop < 96) loadOlder(true)
  }

  // Jump to the newest message once the first page is on screen.
  let didInitialScroll = false
  createEffect(() => {
    const el = scroller()
    if (!el || didInitialScroll || !postsQuery.data) return
    didInitialScroll = true
    requestAnimationFrame(() => {
      scrollToBottom()
      loadOlder()
    })
  })

  // Fonts loading, a growing composer or a viewport change must not silently push the
  // newest message out of view while the reader is still pinned to the bottom.
  createEffect(() => {
    const el = content()
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (atBottom()) scrollToBottom()
    })
    observer.observe(el)
    onCleanup(() => observer.disconnect())
  })

  // Older pages were prepended: keep the reading position and fill short panes.
  let seenPageCount = 0
  createEffect(() => {
    const count = postsQuery.data?.pages.length ?? 0
    if (count === seenPageCount) return
    const prepended = seenPageCount > 0 && count > seenPageCount
    seenPageCount = count
    if (!prepended) return
    const anchor = pendingAnchor
    pendingAnchor = null
    requestAnimationFrame(() => {
      const el = scroller()
      if (!el) return
      if (anchor !== null) el.scrollTop = el.scrollHeight - anchor
      loadOlder()
    })
  })

  // A new message arrived (own post or refetch): follow it when already at the end.
  createEffect(() => {
    const id = messages().at(-1)?.id
    if (id === undefined) return
    if (lastSeenId === undefined) {
      lastSeenId = id
      return
    }
    if (id === lastSeenId) return
    lastSeenId = id
    if (atBottom()) requestAnimationFrame(() => scrollToBottom(true))
  })

  // ---------- composer ----------

  const resizeComposer = () => {
    const el = textareaEl
    if (!el) return
    // A taller composer shrinks the message pane; stay pinned to the newest message
    // unless the reader deliberately scrolled up.
    const pinned = atBottom()
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, MAX_COMPOSER_HEIGHT)}px`
    if (pinned) requestAnimationFrame(() => scrollToBottom())
  }

  const insertBbcode = (tag: string) => {
    const el = textareaEl
    if (!el) return
    const start = el.selectionStart
    const end = el.selectionEnd
    const text = newPost()
    const selected = text.slice(start, end)
    let replacement = ''
    switch (tag) {
      case 'b':
      case 'i':
      case 'u':
        replacement = `[${tag}]${selected || 'text'}[/${tag}]`
        break
      case 'url':
        replacement = selected.startsWith('http')
          ? `[url]${selected}[/url]`
          : `[url=${selected || 'https://example.com'}]odkaz[/url]`
        break
      case 'quote':
        replacement = `[quote]${selected || 'citace'}[/quote]`
        break
      case 'code':
        replacement = `[code]${selected || 'kód'}[/code]`
        break
      case 'list':
        replacement = `[list]\n[*]${selected || tr('položka 1')}\n[*]${tr('položka 2')}\n[/list]`
        break
    }
    setNewPost(text.slice(0, start) + replacement + text.slice(end))
    requestAnimationFrame(() => {
      const pos = start + replacement.length
      el.focus()
      el.setSelectionRange(pos, pos)
      resizeComposer()
    })
  }

  // Shape of the placeholder post shown while the API call is in flight. Negative id
  // keeps it from colliding with server ids; on success it is replaced by the real post.
  const optimisticPost = (text: string): DiscussionPost => {
    const user = auth().user
    return {
      id: -Date.now() - Math.floor(Math.random() * 1000),
      discussionId: discussionId(),
      post: text,
      createdById: user?.id ?? null,
      createdAt: new Date().toISOString(),
      updatedAt: null,
      sticky: false,
      newPost: false,
      userName: user?.callName ?? null,
      reactions: {},
      createdAtStr: '',
      updatedAtStr: null,
      createdBy: user
        ? {
            id: user.id,
            login: user.login,
            callName: user.callName,
            displayName: user.displayName,
            pictureUrl: user.pictureUrl,
            gender: user.gender,
            status: user.status
          }
        : null
    }
  }

  const createMutation = useMutation<
    DiscussionPost,
    Error,
    string,
    { post: DiscussionPost }
  >(() => ({
    mutationFn: (post: string) => createDiscussionPost(discussionId(), post),
    // The message appears immediately; the request finishes in the background. The
    // composer is already cleared, so a slow API never feels like lag.
    onMutate: (text: string) => {
      const post = optimisticPost(text)
      queryClient.setQueryData<ChatCache>(chatKey(), old => {
        const first = old?.pages[0]
        if (!old || !first) return old
        return {
          ...old,
          pages: [{ ...first, posts: [post, ...first.posts] }, ...old.pages.slice(1)]
        }
      })
      setNewPost('')
      if (textareaEl) textareaEl.style.height = 'auto'
      requestAnimationFrame(() => scrollToBottom(true))
      return { post }
    },
    onSuccess: (created, _text, context) => {
      if (context) {
        queryClient.setQueryData<ChatCache>(chatKey(), old =>
          old
            ? {
                ...old,
                pages: old.pages.map(page => ({
                  ...page,
                  posts: page.posts.map(post => (post.id === context.post.id ? created : post))
                }))
              }
            : old
        )
      }
      // The list itself is fresh; only the "new posts" badges need a round-trip.
      void queryClient.invalidateQueries({ queryKey: queryKeys.discussionsWithNew() })
      void queryClient.invalidateQueries({ queryKey: chatKey(), refetchType: 'none' })
      if (textareaEl) textareaEl.focus()
      requestAnimationFrame(() => scrollToBottom(true))
    },
    onError: (_error, text, context) => {
      if (context) {
        queryClient.setQueryData<ChatCache>(chatKey(), old =>
          old
            ? {
                ...old,
                pages: old.pages.map(page => ({
                  ...page,
                  posts: page.posts.filter(post => post.id !== context.post.id)
                }))
              }
            : old
        )
      }
      // Give the text back, so a failed send does not lose the message.
      setNewPost(text)
      requestAnimationFrame(() => {
        textareaEl?.focus()
        resizeComposer()
      })
    }
  }))

  const handleSubmit = (e: SubmitEvent) => {
    e.preventDefault()
    const text = newPost()
    if (!text.trim()) return
    createMutation.mutate(text)
  }

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return
    if (e.isComposing) return
    e.preventDefault()
    if (newPost().trim() && !createMutation.isPending) createMutation.mutate(newPost())
  }

  // ---------- render ----------

  const renderItemBody = (item: ChatItem) => {
    if (item.type === 'day') {
      return (
        <div class="flex items-center gap-3 pt-4 pb-2">
          <div class="flex-1 h-px bg-border" />
          <span class="text-xs font-medium text-muted whitespace-nowrap">{item.label}</span>
          <div class="flex-1 h-px bg-border" />
        </div>
      )
    }

    const post = item.post
    const mine = post.createdById !== null && post.createdById === meId()
    return (
      <ChatMessage
        discussionId={discussionId()}
        post={post}
        grouped={item.grouped}
        canEdit={Boolean(discussion()?.editablePosts) && mine}
        canDelete={
          Boolean(discussion()?.canDelete) ||
          (!Boolean(discussion()?.editablePosts) && mine)
        }
        canStick={Boolean(discussion()?.canStick)}
      />
    )
  }

  // One broken post must never take the whole conversation down with it.
  const renderItem = (item: ChatItem) => (
    <ErrorBoundary
      fallback={
        <p class="py-3 text-xs text-danger">{tr('Tento příspěvek se nepodařilo zobrazit.')}</p>
      }
    >
      {renderItemBody(item)}
    </ErrorBoundary>
  )

  return (
    <Show when={!postsQuery.isPending} fallback={<Loading />}>
      <Show
        when={discussion()}
        fallback={
          <div class="text-center p-8">
            <h2 class="text-xl font-semibold text-text mb-2">{tr('Diskuze nenalezena')}</h2>
            <button class="btn btn-primary" onClick={() => navigate('/discussions')}>
              {tr('Zpět na chat')}
            </button>
          </div>
        }
      >
        {(info) => (
          <div class="chat-shell max-w-3xl mx-auto flex flex-col overflow-hidden">
            {/* Header */}
            <header class="flex-shrink-0 flex items-center gap-2 px-3 py-2 border-b border-border-light">
              <button
                class="header-btn p-2 rounded-lg hover:bg-100"
                onClick={() => navigate('/discussions')}
                aria-label={tr('Zpět na chat')}
              >
                <span class="icon" innerHTML={ICONS['back']} />
              </button>
              <div class="min-w-0 flex-1">
                <h1 class="text-base font-semibold text-text truncate">{info().caption}</h1>
                <div class="flex items-center gap-2 text-xs text-muted">
                  <span>{tr('{n} příspěvků', { n: info().numberOfPosts })}</span>
                  <Show when={info().publicRead}>
                    <span class="badge bg-success-light text-success">{tr('Veřejné')}</span>
                  </Show>
                  <Show when={!info().canWrite}>
                    <span class="badge bg-danger-light text-danger">{tr('Uzamčeno')}</span>
                  </Show>
                  <Show when={info().description}>
                    <span class="hidden sm:block truncate">{info().description}</span>
                  </Show>
                </div>
              </div>
            </header>

            {/* Messages */}
            <div class="relative flex-1 min-h-0">
              <div
                ref={el => setScroller(el)}
                class="chat-scroll h-full overflow-y-auto px-4 pb-2"
                onScroll={handleScroll}
                role="log"
              >
                <div ref={el => setContent(el)} class="flex flex-col">
                  <Show when={postsQuery.isFetchingNextPage}>
                    <div class="flex justify-center pt-3">
                      <span
                        class="icon-sm text-muted animate-spin"
                        innerHTML={ICONS['spinner']}
                        aria-label={tr('Načítání starších příspěvků')}
                      />
                    </div>
                  </Show>
                  <Show when={!postsQuery.hasNextPage && messages().length > 0}>
                    <p class="text-center text-xs text-muted pt-3">{tr('Začátek diskuze')}</p>
                  </Show>

                  <Show
                    when={messages().length > 0}
                    fallback={
                      <p class="text-center text-muted py-10">
                        {tr('Zatím žádné příspěvky. Napište první zprávu.')}
                      </p>
                    }
                  >
                    <For each={items()}>{item => renderItem(item)}</For>
                  </Show>

                  <Show when={postsQuery.isError}>
                    <div class="flex flex-col items-center gap-2 py-6">
                      <p class="text-sm text-danger">
                        {(postsQuery.error as Error | null)?.message ?? tr('Načtení se nezdařilo.')}
                      </p>
                      <button class="btn btn-secondary btn-sm" onClick={() => postsQuery.refetch()}>
                        {tr('Zkusit znovu')}
                      </button>
                    </div>
                  </Show>
                </div>
              </div>

              <Show when={!atBottom()}>
                <button
                  type="button"
                  class="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1 px-3 py-1.5 rounded-md bg-elevated border border-border shadow-md text-xs font-medium text-text hover:bg-100"
                  onClick={() => scrollToBottom(true)}
                >
                  <span class="icon-sm" innerHTML={ICONS['chevronDown']} />
                  {tr('Nejnovější')}
                </button>
              </Show>
            </div>

            {/* Composer */}
            <div class="flex-shrink-0 border-t border-border-light">
              <Show
                when={info().canWrite}
                fallback={
                  <p class="px-4 py-4 text-sm text-muted text-center">
                    {tr('Do této diskuze nemůžete přispívat.')}
                  </p>
                }
              >
                <form onSubmit={handleSubmit} class="px-3 pt-2 pb-2">
                  <div class="flex items-end gap-2 rounded-md border border-border bg-elevated px-2 py-1 transition-colors focus-within:border-primary focus-within:ring-2 focus-within:ring-primary-light">
                    <textarea
                      ref={el => {
                        textareaEl = el
                      }}
                      rows={1}
                      class="chat-input flex-1 text-sm text-text"
                      value={newPost()}
                      onInput={e => {
                        setNewPost(e.currentTarget.value)
                        resizeComposer()
                      }}
                      onKeyDown={handleKeyDown}
                      placeholder={tDiscussions('writePost')}
                      aria-label={tr('Nová zpráva')}
                    />
                    <button
                      type="submit"
                      class="header-btn w-9 h-9 rounded-md mb-1 flex-shrink-0 hover:bg-100 disabled:cursor-not-allowed disabled:opacity-40"
                      disabled={!newPost().trim()}
                      aria-label={tr('Odeslat')}
                      title={tr('Odeslat (Enter)')}
                    >
                      <span class="icon-md" innerHTML={ICONS['send']} />
                    </button>
                  </div>

                  <div class="mt-1 flex items-center justify-between sm:justify-start gap-1 sm:gap-3">
                    <For each={BBCODE_BUTTONS}>
                      {btn => (
                        <button
                          type="button"
                          class="p-2 rounded-md text-muted hover:bg-100 hover:text-text"
                          title={tr(btn.title)}
                          aria-label={tr(btn.title)}
                          onClick={() => insertBbcode(btn.tag)}
                        >
                          <span class="icon-sm" innerHTML={ICONS[btn.icon]} />
                        </button>
                      )}
                    </For>
                  </div>

                  <Show when={createMutation.isError}>
                    <p class="mt-2 text-xs text-danger">
                      {(createMutation.error as Error | null)?.message ?? tr('Odeslání se nezdařilo.')}
                    </p>
                  </Show>
                </form>
              </Show>
            </div>
          </div>
        )}
      </Show>
    </Show>
  )
}

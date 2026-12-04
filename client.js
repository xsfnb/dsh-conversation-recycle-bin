/**
 * Client half of the conversation recycle bin bundle.
 *
 * Two surfaces, one Host contract:
 * - a trash button on every sidebar conversation row (hover strip), and
 * - a 回收站 page in Settings that lists trashed conversations, restores them,
 *   and permanently deletes them.
 *
 * The page talks to `index.js` over the Host-owned `/plugin-api` routes with a
 * same-origin `fetch` (the page's own cookie authorizes it, exactly as the
 * shipped client plugins reach their Host routes). No DSH Client package is
 * imported and no generated Remote namespace is required, so a DSH update cannot
 * change the shape of this half's dependencies.
 */

window.__ModuleLoader__.load({
  id: 'dsh-conversation-recycle-bin',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Must match `API_VERSION` in index.js. */
    const API_VERSION = 1
    /** Document-relative like the shipped client plugins' own Host routes. */
    const ENDPOINT = 'plugin-api/conversation-recycle-bin'
    const CSRF_HEADER = 'x-dsh-plugin'
    const CSRF_VALUE = 'conversation-recycle-bin'

    const TEXT = {
      zh: {
        rowAction: '移入回收站',
        rowConfirm: '再次点击确认删除',
        rowDone: '已移入回收站',
        rowBusy: '正在移入回收站…',
        sectionTitle: '对话回收站',
        sectionSubtitle: '删除的对话会在回收站保留 {days} 天，期间可随时恢复；到期后自动永久删除。',
        reload: '刷新',
        refreshing: '刷新中…',
        empty: '回收站是空的。',
        emptyHint: '在对话列表里点击行尾的删除按钮，对话就会被移到这里。',
        untitled: '（无标题对话）',
        deletedAt: '删除于 {time}',
        daysLeft: '{days} 天后永久删除',
        dueNow: '即将永久删除',
        restore: '恢复',
        restoreBusy: '恢复中…',
        purge: '永久删除',
        purgeConfirm: '确认永久删除',
        purgeBusy: '删除中…',
        cancel: '取消',
        emptyAll: '清空回收站',
        emptyAllConfirm: '确认全部永久删除',
        emptyAllBusy: '清空中…',
        purgeExpired: '清理到期项',
        restored: '已恢复《{title}》，侧边栏可能仍需刷新才能看到。',
        purged: '已永久删除《{title}》。',
        purgedExpired: '已永久删除到期的回收站条目。',
        emptied: '已清空回收站。',
        loadFailed: '无法读取回收站：{message}',
        actionFailed: '操作失败：{message}',
        errSessionLive: '这个对话正在使用中（有未结束的任务），先结束任务或切换到别的对话再删除。',
        errSessionMissing: '磁盘上已经找不到这个对话，可能已被其他工具删除。',
        errTrashMissing: '回收站里没有这个条目，可能已被清理。',
        errTrashDataMissing: '回收站里的对话数据已不存在，可能被手动清理了。',
        errUnsupportedStore: '当前对话不是文件存储布局，插件无法安全移动它。',
        errIncompatible: '插件与当前 DSH 版本不兼容，已停止写操作。',
        incompatible: '插件与当前 DSH {version} 不兼容（缺少 {missing}），已停止写操作。请更新插件。',
        degraded: '部分可选接口不可用：{missing}',
        versionMismatch: 'Host 与页面里的插件版本不一致（Host API v{host} / 页面 v{page}）。请重新载入页面后再试。',
        compatOk: '接口已对 DSH {version} 校验（{time}）',
        storage: '回收站位置：{path}',
        reloadPage: '重新载入页面',
        reloadHint: '恢复的对话需要重新载入页面才会出现在侧边栏。',
      },
      en: {
        rowAction: 'Move to recycle bin',
        rowConfirm: 'Click again to confirm',
        rowDone: 'Moved to recycle bin',
        rowBusy: 'Moving…',
        sectionTitle: 'Conversation recycle bin',
        sectionSubtitle:
          'Deleted conversations stay restorable for {days} days, then are permanently deleted automatically.',
        reload: 'Refresh',
        refreshing: 'Refreshing…',
        empty: 'The recycle bin is empty.',
        emptyHint: 'Use the delete button at the end of a conversation row to move it here.',
        untitled: '(untitled conversation)',
        deletedAt: 'Deleted {time}',
        daysLeft: 'Permanent deletion in {days} days',
        dueNow: 'Due for permanent deletion',
        restore: 'Restore',
        restoreBusy: 'Restoring…',
        purge: 'Delete permanently',
        purgeConfirm: 'Confirm permanent deletion',
        purgeBusy: 'Deleting…',
        cancel: 'Cancel',
        emptyAll: 'Empty recycle bin',
        emptyAllConfirm: 'Confirm deleting everything',
        emptyAllBusy: 'Emptying…',
        purgeExpired: 'Delete expired',
        restored: 'Restored "{title}". The sidebar may need a reload to show it.',
        purged: 'Permanently deleted "{title}".',
        purgedExpired: 'Expired recycle bin entries are permanently deleted.',
        emptied: 'Recycle bin emptied.',
        loadFailed: 'Cannot read the recycle bin: {message}',
        actionFailed: 'Action failed: {message}',
        errSessionLive: 'This conversation is in use (a task is still running). Finish or stop it, then delete.',
        errSessionMissing: 'This conversation is no longer on disk; another tool may have removed it.',
        errTrashMissing: 'The recycle bin has no such entry; it may already have been cleaned.',
        errTrashDataMissing: 'The trashed conversation data is gone; it may have been removed by hand.',
        errUnsupportedStore: 'This conversation does not use the file store, so the plugin will not move it.',
        errIncompatible: 'The plugin is incompatible with this DSH release, so writes are stopped.',
        incompatible: 'This plugin is incompatible with DSH {version} (missing {missing}); writes are stopped.',
        degraded: 'Optional interfaces unavailable: {missing}',
        versionMismatch: 'Host and page plugin versions differ (host API v{host} / page v{page}). Reload the page.',
        compatOk: 'Interfaces verified against DSH {version} ({time})',
        storage: 'Recycle bin folder: {path}',
        reloadPage: 'Reload page',
        reloadHint: 'A restored conversation needs a page reload before the sidebar lists it.',
      },
    }

    /**
     * Pick the UI language from the Client locale service, then the browser.
     *
     * `LocaleSnapshot` is `{ active, locales, revision }`; the older `id` shape is
     * still accepted so a page that changes it keeps a working plugin.
     * @param ctx - Client plugin context.
     * @returns 'zh' or 'en'.
     */
    function activeLanguage(ctx) {
      let raw
      try {
        const locale = typeof ctx?.get === 'function' ? ctx.get('locale') : undefined
        raw = locale?.getLocale?.() ?? locale?.getSnapshot?.()
      } catch {
        raw = undefined
      }
      const id =
        typeof raw === 'string'
          ? raw
          : typeof raw?.active === 'string'
            ? raw.active
            : typeof raw?.id === 'string'
              ? raw.id
              : undefined
      if (typeof id === 'string' && id !== '') return id.toLowerCase().startsWith('zh') ? 'zh' : 'en'
      try {
        if (typeof navigator !== 'undefined' && /^zh/i.test(String(navigator.language ?? ''))) return 'zh'
      } catch {
        // A page without navigator keeps the English dictionary.
      }
      return 'en'
    }

    /**
     * Build one translate function with `{name}` interpolation.
     * @param language - 'zh' or 'en'.
     * @returns translate function.
     */
    function translator(language) {
      const primary = TEXT[language] ?? TEXT.en
      return (key, params) => {
        const template = primary[key] ?? TEXT.en[key] ?? key
        if (!params) return template
        return template.replace(/\{(\w+)\}/g, (match, name) =>
          Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
        )
      }
    }

    /**
     * Dictionary key that explains one Host failure code, when it has one.
     * A refusal is a normal answer, not a crash: the Host says why it refused,
     * and the page shows that reason instead of a bare status.
     */
    const FAILURE_KEYS = {
      'session/live': 'errSessionLive',
      'session/not-found': 'errSessionMissing',
      'trash/not-found': 'errTrashMissing',
      'trash/missing': 'errTrashDataMissing',
      'persistence/unsupported': 'errUnsupportedStore',
      'plugin/incompatible': 'errIncompatible',
    }

    /**
     * Display text for one failed call.
     * @param error - the thrown error, carrying `code` when the Host answered.
     * @param t - translate function.
     * @param wrapper - template key for the generic form; omitted for the bare sentence.
     * @returns the text to show.
     */
    function failureText(error, t, wrapper) {
      const code = typeof error?.code === 'string' ? error.code : ''
      const key = Object.prototype.hasOwnProperty.call(FAILURE_KEYS, code) ? FAILURE_KEYS[code] : ''
      if (key !== '') return t(key)
      const message = String(error?.message ?? error)
      return wrapper === undefined ? message : t(wrapper, { message })
    }

    /**
     * Call one Host route and unwrap its envelope.
     * @param segment - route segment after the plugin prefix.
     * @param body - request body; omitted for GET.
     * @returns the payload `data`.
     */
    async function request(segment, body) {
      const url = `${ENDPOINT}/${segment}`
      const init =
        body === undefined
          ? { method: 'GET', headers: { accept: 'application/json' }, credentials: 'same-origin' }
          : {
              method: 'POST',
              headers: {
                accept: 'application/json',
                'content-type': 'application/json',
                [CSRF_HEADER]: CSRF_VALUE,
              },
              credentials: 'same-origin',
              body: JSON.stringify(body),
            }
      let response
      try {
        response = await fetch(url, init)
      } catch (error) {
        throw new Error(`network: ${error?.message ?? error}`)
      }
      let payload
      try {
        payload = await response.json()
      } catch {
        payload = undefined
      }
      // A refusal arrives as `{ ok: false, error: { code, message } }` with a
      // 4xx status. Read that envelope first: the Host's sentence is the useful
      // answer, and a bare `HTTP 400` hides both the reason and the fix.
      const failure = payload !== null && typeof payload === 'object' ? payload.error : undefined
      if (payload !== null && typeof payload === 'object' && payload.ok === false && typeof failure?.message === 'string') {
        const error = new Error(failure.message)
        error.code = typeof failure.code === 'string' ? failure.code : 'plugin/error'
        error.status = response.status
        throw error
      }
      if (!response.ok || payload === null || payload === undefined || payload.ok !== true) {
        throw new Error(`HTTP ${response.status}`)
      }
      return payload.data
    }

    /**
     * Format a byte count for one row.
     * @param bytes - byte count.
     * @returns display string.
     */
    function formatBytes(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '—'
      if (bytes < 1024) return `${bytes} B`
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
      return `${(bytes / 1024 / 1024).toFixed(1)} MB`
    }

    /**
     * Format one timestamp for display.
     * @param value - milliseconds since epoch.
     * @returns display string.
     */
    function formatTime(value) {
      try {
        return new Date(value).toLocaleString()
      } catch {
        return String(value)
      }
    }

    /** Shared control styles: host tokens only, no literal colors. */
    const styles = {
      button: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        padding: '4px 10px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: '12px',
        cursor: 'pointer',
        lineHeight: '18px',
      },
      danger: {
        borderColor: 'var(--dsw-alias-state-error-primary)',
        color: 'var(--dsw-alias-state-error-primary)',
      },
      primary: {
        borderColor: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-brand-primary)',
      },
      row: {
        display: 'flex',
        alignItems: 'center',
        gap: '12px',
        padding: '10px 0',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
      },
      rowBody: { flex: '1 1 auto', minWidth: '0' },
      rowTitle: {
        fontSize: '13px',
        color: 'var(--dsw-alias-label-primary)',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      meta: {
        marginTop: '2px',
        fontSize: '12px',
        color: 'var(--dsw-alias-label-secondary)',
      },
      notice: {
        marginBottom: '10px',
        padding: '8px 10px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l1)',
        fontSize: '12px',
        color: 'var(--dsw-alias-label-secondary)',
      },
      heading: {
        margin: '0 0 4px',
        fontSize: '15px',
        fontWeight: '600',
        color: 'var(--dsw-alias-label-primary)',
      },
      subtitle: {
        margin: '0 0 14px',
        fontSize: '12px',
        lineHeight: '18px',
        color: 'var(--dsw-alias-label-secondary)',
      },
      footer: {
        marginTop: '14px',
        display: 'flex',
        flexWrap: 'wrap',
        gap: '8px',
        alignItems: 'center',
      },
      path: {
        marginTop: '12px',
        fontSize: '11px',
        color: 'var(--dsw-alias-label-secondary)',
        wordBreak: 'break-all',
      },
    }

    /**
     * One inline SVG glyph for the row button.
     * @param phase - current button phase.
     * @returns a React element.
     */
    function rowGlyph(phase) {
      const common = {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { display: 'block' },
      }
      if (phase === 'done') {
        return h('svg', common, h('path', { d: 'M3 8.5l3 3 7-7' }))
      }
      if (phase === 'error') {
        return h('svg', common, h('path', { d: 'M8 3v6' }), h('path', { d: 'M8 12.2v.3' }))
      }
      if (phase === 'busy') {
        return h('svg', common, h('circle', { cx: 8, cy: 8, r: 5, strokeDasharray: '3 3' }))
      }
      return h(
        'svg',
        common,
        h('path', { d: 'M2.5 4.5h11' }),
        h('path', { d: 'M6 4.5V3.2h4v1.3' }),
        h('path', { d: 'M4 4.5l.7 8.1h6.6l.7-8.1' }),
        phase === 'confirm' ? h('path', { d: 'M6.6 7.4v3.4M9.4 7.4v3.4' }) : null,
      )
    }

    /**
     * Build the per-row delete button.
     * @param t - translate function.
     * @returns a React component for `sidebar.workspaces.session.row.action`.
     */
    function makeRowAction(t) {
      return function ConversationTrashButton(props) {
        const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
        const title = typeof props?.displayTitle === 'string' ? props.displayTitle : ''
        const [phase, setPhase] = React.useState('idle')
        const [message, setMessage] = React.useState('')

        // The conversation the main view holds is the one the Host has open, and
        // moving it would pull the log out from under the page. The documented
        // per-Session answer is `useSessionRetainInfo(id, selector)`: `mainView`
        // counts the open references. `usePanelInfo` says which *layout* panel is
        // selected, not which conversation, so it cannot answer this question.
        const retainInfo = props?.useSessionRetainInfo
        const openInMainView =
          sessionId !== '' && typeof retainInfo === 'function'
            ? retainInfo(sessionId, info => (info?.retainedBy?.mainView ?? 0) > 0) === true
            : false

        React.useEffect(() => {
          if (phase !== 'confirm') return undefined
          const timer = setTimeout(() => {
            setPhase(current => (current === 'confirm' ? 'idle' : current))
          }, 4000)
          return () => clearTimeout(timer)
        }, [phase])

        if (sessionId === '' || openInMainView) return null

        const labels = {
          idle: t('rowAction'),
          confirm: t('rowConfirm'),
          busy: t('rowBusy'),
          done: t('rowDone'),
          error: message || t('rowAction'),
        }
        const color =
          phase === 'confirm' || phase === 'error'
            ? 'var(--dsw-alias-state-error-primary)'
            : phase === 'done'
              ? 'var(--dsw-alias-state-success-primary)'
              : 'var(--dsw-alias-label-secondary)'

        const onClick = async event => {
          try {
            event?.preventDefault?.()
            event?.stopPropagation?.()
          } catch {
            // A synthetic event without those methods still gets the action.
          }
          if (phase === 'idle') {
            setPhase('confirm')
            return
          }
          if (phase === 'error') {
            setMessage('')
            setPhase('idle')
            return
          }
          if (phase !== 'confirm') return
          setPhase('busy')
          try {
            await request('trash', { sessionId, title })
            setPhase('done')
          } catch (error) {
            setMessage(failureText(error, t))
            setPhase('error')
            try {
              console.error('[conversation-recycle-bin] moving the conversation failed', error)
            } catch {
              // A page without console keeps the inline error state.
            }
          }
        }

        return h(
          'button',
          {
            type: 'button',
            title: labels[phase],
            'aria-label': labels[phase],
            disabled: phase === 'busy' || phase === 'done',
            'data-dsh-recycle-bin': phase,
            onClick,
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '24px',
              height: '24px',
              padding: '0',
              border: phase === 'confirm' ? '1px solid var(--dsw-alias-state-error-primary)' : '1px solid transparent',
              borderRadius: '6px',
              background: 'transparent',
              color,
              cursor: phase === 'busy' || phase === 'done' ? 'default' : 'pointer',
              opacity: phase === 'done' ? 0.75 : 1,
            },
          },
          rowGlyph(phase),
        )
      }
    }

    /**
     * Build the Settings page.
     * @param t - translate function.
     * @returns a React component for `settings.section`.
     */
    function makeSection(t) {
      return function ConversationRecycleBinSection() {
        const [model, setModel] = React.useState({ status: 'loading', data: null, error: '' })
        const [pendingPurge, setPendingPurge] = React.useState('')
        const [pendingEmpty, setPendingEmpty] = React.useState(false)
        const [busy, setBusy] = React.useState('')
        const [notice, setNotice] = React.useState({ kind: '', text: '' })
        const [needsReload, setNeedsReload] = React.useState(false)
        const alive = React.useRef(true)

        React.useEffect(() => {
          alive.current = true
          return () => {
            alive.current = false
          }
        }, [])

        const load = React.useCallback(async () => {
          try {
            const data = await request('state')
            if (alive.current) setModel({ status: 'ready', data, error: '' })
          } catch (error) {
            if (alive.current) setModel({ status: 'error', data: null, error: String(error?.message ?? error) })
          }
        }, [])

        React.useEffect(() => {
          void load()
          const timer = setInterval(() => void load(), 60_000)
          return () => clearInterval(timer)
        }, [load])

        const data = model.data
        const ageOutVersion = data !== null && data !== undefined && data.apiVersion !== API_VERSION
        const blocked =
          ageOutVersion || (data !== null && data !== undefined && typeof data.status === 'string' && data.status === 'incompatible')

        /**
         * Run one mutation and fold the returned state back into the page.
         * @param segment - Host route segment.
         * @param body - request body.
         * @param key - busy key.
         * @param success - notice text shown on success.
         * @param reload - whether the sidebar needs a page reload afterwards.
         */
        const mutate = async (segment, body, key, success, reload = false) => {
          setBusy(key)
          setNotice({ kind: '', text: '' })
          setNeedsReload(false)
          try {
            const result = await request(segment, body)
            const next = result?.state ?? null
            if (alive.current && next !== null) setModel({ status: 'ready', data: next, error: '' })
            if (alive.current && success) {
              setNotice({ kind: 'ok', text: success })
              setNeedsReload(reload)
            }
          } catch (error) {
            if (alive.current) setNotice({ kind: 'error', text: failureText(error, t, 'actionFailed') })
          } finally {
            if (alive.current) {
              setBusy('')
              setPendingPurge('')
              setPendingEmpty(false)
            }
          }
        }

        const entries = Array.isArray(data?.entries) ? data.entries : []

        const header = h(
          'div',
          null,
          h('h3', { style: styles.heading }, t('sectionTitle')),
          h('p', { style: styles.subtitle }, t('sectionSubtitle', { days: data?.retentionDays ?? 7 })),
        )

        let banner = null
        if (model.status === 'error') {
          banner = h('div', { style: { ...styles.notice, color: 'var(--dsw-alias-state-error-primary)' } }, t('loadFailed', { message: model.error }))
        } else if (ageOutVersion) {
          banner = h('div', { style: { ...styles.notice, color: 'var(--dsw-alias-state-error-primary)' } }, t('versionMismatch', { host: data?.apiVersion ?? '?', page: API_VERSION }))
        } else if (data?.status === 'incompatible') {
          banner = h(
            'div',
            { style: { ...styles.notice, color: 'var(--dsw-alias-state-error-primary)' } },
            t('incompatible', {
              version: data?.dshVersion ?? '?',
              missing: (data?.missing ?? []).join(', '),
            }),
          )
        } else if (data?.status === 'degraded') {
          banner = h('div', { style: { ...styles.notice, color: 'var(--dsw-alias-state-warn-primary)' } }, t('degraded', { missing: (data?.degraded ?? []).join(', ') }))
        }

        const noticeNode =
          notice.text === ''
            ? null
            : h(
                'div',
                {
                  style: {
                    ...styles.notice,
                    color: notice.kind === 'error' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-state-success-primary)',
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '8px',
                    alignItems: 'center',
                  },
                },
                h('span', null, notice.text),
                needsReload
                  ? h(
                      'button',
                      {
                        type: 'button',
                        style: { ...styles.button, ...styles.primary },
                        onClick: () => {
                          try {
                            location.reload()
                          } catch {
                            // A page without location keeps the hint text alone.
                          }
                        },
                      },
                      t('reloadPage'),
                    )
                  : null,
              )

        const rows = entries.map(entry => {
          const id = String(entry.id)
          const purging = pendingPurge === id
          return h(
            'div',
            { key: id, style: styles.row },
            h(
              'div',
              { style: styles.rowBody },
              h('div', { style: styles.rowTitle, title: entry.title || id }, entry.title || t('untitled')),
              h(
                'div',
                { style: styles.meta },
                `${t('deletedAt', { time: formatTime(entry.trashedAt) })} · ${
                  entry.daysLeft > 0 ? t('daysLeft', { days: entry.daysLeft }) : t('dueNow')
                } · ${formatBytes(entry.bytes)}`,
              ),
            ),
            h(
              'div',
              { style: { display: 'flex', gap: '6px', flex: '0 0 auto' } },
              h(
                'button',
                {
                  type: 'button',
                  style: { ...styles.button, ...styles.primary },
                  disabled: busy !== '' || blocked,
                  onClick: () =>
                    void mutate(
                      'restore',
                      { id },
                      `restore:${id}`,
                      t('restored', { title: entry.title || id }),
                      true,
                    ),
                },
                busy === `restore:${id}` ? t('restoreBusy') : t('restore'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: { ...styles.button, ...styles.danger },
                  disabled: busy !== '' || blocked,
                  onClick: () => {
                    if (!purging) {
                      setPendingPurge(id)
                      return
                    }
                    void mutate('purge', { id }, `purge:${id}`, t('purged', { title: entry.title || id }))
                  },
                },
                busy === `purge:${id}` ? t('purgeBusy') : purging ? t('purgeConfirm') : t('purge'),
              ),
              purging
                ? h(
                    'button',
                    {
                      type: 'button',
                      style: styles.button,
                      disabled: busy !== '',
                      onClick: () => setPendingPurge(''),
                    },
                    t('cancel'),
                  )
                : null,
            ),
          )
        })

        const emptyState =
          rows.length === 0 && model.status === 'ready'
            ? h(
                'div',
                { style: { ...styles.notice, padding: '18px 12px', textAlign: 'center' } },
                h('div', { style: { color: 'var(--dsw-alias-label-primary)' } }, t('empty')),
                h('div', { style: styles.meta }, t('emptyHint')),
              )
            : null

        const footer = h(
          'div',
          { style: styles.footer },
          h(
            'button',
            {
              type: 'button',
              style: styles.button,
              disabled: busy !== '',
              onClick: () => {
                setNotice({ kind: '', text: '' })
                void load()
              },
            },
            model.status === 'loading' ? t('refreshing') : t('reload'),
          ),
          entries.length > 0
            ? h(
                'button',
                {
                  type: 'button',
                  style: { ...styles.button, ...styles.danger },
                  disabled: busy !== '' || blocked,
                  onClick: () => {
                    if (!pendingEmpty) {
                      setPendingEmpty(true)
                      return
                    }
                    void mutate('empty', {}, 'empty', t('emptied'))
                  },
                },
                busy === 'empty' ? t('emptyAllBusy') : pendingEmpty ? t('emptyAllConfirm') : t('emptyAll'),
              )
            : null,
          pendingEmpty
            ? h(
                'button',
                { type: 'button', style: styles.button, disabled: busy !== '', onClick: () => setPendingEmpty(false) },
                t('cancel'),
              )
            : null,
          entries.length > 0
            ? h(
                'button',
                {
                  type: 'button',
                  style: styles.button,
                  disabled: busy !== '' || blocked,
                  onClick: () => void mutate('purge-expired', {}, 'expired', t('purgedExpired')),
                },
                t('purgeExpired'),
              )
            : null,
        )

        const compatLine =
          data?.status === 'ok' && typeof data?.dshVersion === 'string'
            ? h(
                'div',
                { style: styles.path },
                t('compatOk', { version: data.dshVersion, time: formatTime(data.verifiedAt) }),
              )
            : null

        const pathLine =
          typeof data?.trashRoot === 'string' && data.trashRoot !== ''
            ? h('div', { style: styles.path }, t('storage', { path: data.trashRoot }))
            : null

        return h(
          'div',
          { 'data-dsh-recycle-bin-page': 'root' },
          header,
          banner,
          noticeNode,
          emptyState,
          h('div', null, rows),
          footer,
          pathLine,
          compatLine,
        )
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const t = translator(activeLanguage(ctx))
        const RowAction = makeRowAction(t)
        const Section = makeSection(t)

        ctx.slots.inject('sidebar.workspaces.session.row.action', () =>
          ctx.slots.register(
            {
              name: 'sidebar.workspaces.session.row.action',
              id: 'conversation-recycle-bin',
              order: 150,
              label: () => t('rowAction'),
            },
            RowAction,
          ),
        )

        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'conversation-recycle-bin',
              order: 30,
              label: () => t('sectionTitle'),
            },
            Section,
          ),
        )
      },
    }
  },
})

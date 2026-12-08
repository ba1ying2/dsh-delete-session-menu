/**
 * dsh-delete-session-menu — browser half.
 *
 * Contributes one `sidebar.workspaces.session.menu.item` row and the
 * `shell.overlay` confirmation dialog it raises. Deleting moves the session
 * into the host's trash bucket, so the dialog turns into a short "undo" state
 * for ten seconds before the page reloads; the host purges trash older than
 * seven days on start-up.
 *
 * The row lives in the per-conversation "…" menu next to pin / rename / fork /
 * archive; the dialog lives in the overlay slot because the menu — and the row
 * that owns it — unmounts as soon as it closes.
 */
window.__ModuleLoader__.load({
  id: 'dsh-delete-session-menu',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')

    const MENU_SLOT = 'sidebar.workspaces.session.menu.item'
    const OVERLAY_SLOT = 'shell.overlay'
    const DELETE_ROUTE = 'session-delete/exec'
    const RESTORE_ROUTE = 'session-delete/restore'
    const UNDO_WINDOW_MS = 10000

    // ---- copy: follow the document language, default to English ----
    function currentLanguage() {
      try {
        const tag = document.documentElement.lang || navigator.language || 'en'
        return String(tag).toLowerCase()
      } catch {
        return 'en'
      }
    }
    const COPY = {
      zh: {
        menu: '删除会话',
        title: '删除会话',
        description: (name) => `“${name}”的对话记录会从本机删除，可在 10 秒内撤销。`,
        note: '删除后该会话移入回收站，侧栏立即消失；回收站保留 7 天。',
        cancel: '取消',
        confirm: '删除',
        busy: '删除中…',
        close: '关闭',
        doneTitle: '已删除',
        doneNote: (name) => `“${name}”已移入回收站，可在 10 秒内撤销。`,
        undo: '撤销',
        finish: '完成',
        undoing: '恢复中…',
        undoFailed: '撤销失败',
        seconds: (n) => `${n} 秒后自动刷新`,
      },
      en: {
        menu: 'Delete conversation',
        title: 'Delete conversation',
        description: (name) => `“${name}” will be deleted from this machine. You can undo for 10 seconds.`,
        note: 'The conversation moves to the trash and leaves the sidebar immediately; the trash keeps it for 7 days.',
        cancel: 'Cancel',
        confirm: 'Delete',
        busy: 'Deleting…',
        close: 'Close',
        doneTitle: 'Deleted',
        doneNote: (name) => `“${name}” is in the trash. Undo is available for 10 seconds.`,
        undo: 'Undo',
        finish: 'Done',
        undoing: 'Restoring…',
        undoFailed: 'Undo failed',
        seconds: (n) => `Refreshing in ${n}s`,
      },
    }
    const t = () => (currentLanguage().startsWith('zh') ? COPY.zh : COPY.en)

    // ---- one-shot request store shared by the menu row and the dialog ----
    const listeners = new Set()
    let pending = null
    const notify = () => {
      for (const listener of listeners) listener()
    }
    const subscribe = (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
    const snapshot = () => pending
    const requestDelete = (request) => {
      pending = request
      notify()
    }
    const settle = () => {
      pending = null
      notify()
    }
    function usePending() {
      return React.useSyncExternalStore(subscribe, snapshot, snapshot)
    }

    /** POST a JSON call to the host half; resolves with its `value`. */
    async function callHost(route, body) {
      const url = new URL(route, document.baseURI)
      let response
      try {
        response = await fetch(url.href, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      } catch (error) {
        throw new Error(error instanceof Error ? error.message : String(error))
      }
      const parsed = await response.json().catch(() => null)
      if (!response.ok || parsed === null || parsed.ok !== true) {
        throw new Error(
          parsed !== null && typeof parsed.error === 'string' ? parsed.error : `HTTP ${response.status}`,
        )
      }
      return parsed.value
    }

    /**
     * Menu row: close the owner menu first, then raise the confirmation. The
     * menu open state arrives through the slot's shared hook context.
     */
    function DeleteSessionMenuItem(props) {
      const sessionId = props.sessionId
      const displayTitle = props.displayTitle
      const useMenuOpenState = props.useMenuOpenState
      const menuState = typeof useMenuOpenState === 'function' ? useMenuOpenState() : undefined
      const setMenuOpen = Array.isArray(menuState) ? menuState[1] : undefined
      return React.createElement(
        primitives.MenuItemButton,
        {
          icon: React.createElement(primitives.IconTrashOutlineRegular, { size: 14 }),
          onSelect: () => {
            if (typeof setMenuOpen === 'function') setMenuOpen(false)
            requestDelete({ sessionId, displayTitle })
          },
        },
        t().menu,
      )
    }

    /** The overlay entry: nothing while no request is pending. */
    function DeleteSessionDialog() {
      const request = usePending()
      if (request === null) return null
      return React.createElement(DeleteSessionForm, { request, key: request.sessionId })
    }

    /** One request's dialog: confirm, then a ten-second undo window. */
    function DeleteSessionForm(props) {
      const request = props.request
      const copy = t()
      const [phase, setPhase] = React.useState('confirm')
      const [trashToken, setTrashToken] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [remaining, setRemaining] = React.useState(Math.ceil(UNDO_WINDOW_MS / 1000))

      // Countdown + automatic reload once the undo window closes.
      React.useEffect(() => {
        if (phase !== 'done') return undefined
        const startedAt = Date.now()
        const timer = setInterval(() => {
          const left = Math.max(0, Math.ceil((UNDO_WINDOW_MS - (Date.now() - startedAt)) / 1000))
          setRemaining(left)
        }, 250)
        const reload = setTimeout(() => {
          window.location.reload()
        }, UNDO_WINDOW_MS)
        return () => {
          clearInterval(timer)
          clearTimeout(reload)
        }
      }, [phase])

      const close = () => {
        if (busy) return
        if (phase === 'done') window.location.reload()
        else settle()
      }

      const confirm = () => {
        if (busy) return
        setBusy(true)
        setError(null)
        callHost(DELETE_ROUTE, { sessionId: request.sessionId })
          .then((value) => {
            setBusy(false)
            setTrashToken(value?.trashToken ?? null)
            setPhase('done')
          })
          .catch((reason) => {
            setBusy(false)
            setError(reason instanceof Error ? reason.message : String(reason))
          })
      }

      const undo = () => {
        if (busy) return
        if (trashToken === null) {
          window.location.reload()
          return
        }
        setBusy(true)
        setError(null)
        callHost(RESTORE_ROUTE, { token: trashToken })
          .then(() => {
            settle()
            window.location.reload()
          })
          .catch((reason) => {
            setBusy(false)
            setError(`${copy.undoFailed}: ${reason instanceof Error ? reason.message : String(reason)}`)
          })
      }

      const name = request.displayTitle === undefined || request.displayTitle === ''
        ? request.sessionId
        : request.displayTitle

      const footer = phase === 'done'
        ? React.createElement(
          React.Fragment,
          null,
          React.createElement(primitives.Button, { variant: 'outline', disabled: busy, onClick: close }, copy.finish),
          React.createElement(primitives.Button, { variant: 'primary', disabled: busy, onClick: undo }, busy ? copy.undoing : copy.undo),
        )
        : React.createElement(
          React.Fragment,
          null,
          React.createElement(primitives.Button, { variant: 'outline', disabled: busy, onClick: close }, copy.cancel),
          React.createElement(primitives.Button, { variant: 'primary', disabled: busy, onClick: confirm }, busy ? copy.busy : copy.confirm),
        )

      const body = phase === 'done'
        ? [
          React.createElement('div', { key: 'done', style: { lineHeight: '20px' } }, copy.doneNote(name)),
          React.createElement('div', { key: 'left', style: { marginTop: '6px', opacity: 0.7 } }, copy.seconds(remaining)),
        ]
        : [
          React.createElement('div', { key: 'warn', style: { lineHeight: '20px' } }, copy.note),
        ]
      if (error !== null) {
        body.push(React.createElement(
          'div',
          { key: 'error', role: 'alert', style: { marginTop: '8px', color: 'var(--dsw-alias-state-warning-primary, #d44)' } },
          error,
        ))
      }

      return React.createElement(
        primitives.Modal,
        {
          open: true,
          onClose: close,
          closeLabel: copy.close,
          title: phase === 'done' ? copy.doneTitle : copy.title,
          description: phase === 'done' ? copy.doneNote(name) : copy.description(name),
          footer,
        },
        body,
      )
    }

    /** Client plugin body: register the menu row and its dialog. */
    function apply(ctx) {
      ctx.slots.inject(MENU_SLOT, () => ctx.slots.register({
        name: MENU_SLOT,
        id: 'session-delete',
        order: 500,
      }, DeleteSessionMenuItem))
      ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
        name: OVERLAY_SLOT,
        id: 'session-delete-confirm',
      }, DeleteSessionDialog))
    }

    exports.name = 'dsh-delete-session-menu'
    exports.inject = ['slots']
    exports.apply = apply
    return module.exports
  },
})

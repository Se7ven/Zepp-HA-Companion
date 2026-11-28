import { createWidget, widget, align, text_style, prop, deleteWidget, event } from '@zos/ui'
import { push } from '@zos/router'
import { localStorage } from '@zos/storage'
import { px } from '@zos/utils'
import { getText } from '@zos/i18n'

// NOTE: the legacy `i18n` module compiles to a console.log stub when
// apiVersion.minVersion >= 2.0 (device builds) — gettext() returns undefined there.
// @zos/i18n getText is the supported API for 4.0 builds; the wrapper keeps a
// key fallback so a missing translation never blanks the UI.
const gettext = (key) => {
  try {
    const value = getText(key)
    return typeof value === 'string' && value ? value : key
  } catch (e) {
    return key
  }
}
import { log } from '@zos/utils'
import { BasePage } from '@zeppos/zml/base-page'
import { splitEntity, isActionable } from '../../utils/ha'
import { REFRESH_INTERVAL_MS } from '../../utils/config/constants'
import { ICON_FONT, iconChar, DOMAIN_ICON } from '../../utils/icons'

const logger = log.getLogger('ha-area')
logger.log('module load')

/* Robust helpers: native widget calls can throw non-Error objects on some firmwares */
function errStr(error) {
  try {
    return String((error && error.message) || error) + ' | ' + JSON.stringify(error)
  } catch (e) {
    return String(error)
  }
}

function safeDestroy(w) {
  if (!w) return
  try {
    deleteWidget(w)
  } catch (e) {
    logger.log('safeDestroy failed: ' + errStr(e))
  }
}


const PAGE_W = 480
const MARGIN = 24
// rows are inset wider than the header text: on the round screen a full-width
// button touches the clipped edge, ~75% width stays fully visible
const ROW_X = 56
const GAP = 10
const ROW_H = 84
const HEADER_H = 48

const COLOR_TEXT = 0xffffff
const COLOR_SUBTLE = 0x9e9e9e
const COLOR_ON = 0x43a047
const COLOR_OFF = 0x37474f
const COLOR_CACHED = 0xffb74d

function dim(color) {
  const r = ((color >> 16) & 0xff) * 0.65
  const g = ((color >> 8) & 0xff) * 0.65
  const b = (color & 0xff) * 0.65
  return ((r << 16) | (g << 8) | b) & 0xffffff
}

function domainLabel(domain) {
  const label = gettext('domain_' + domain)
  return label.indexOf('domain_') === 0 ? domain : label
}

Page(
  BasePage({
  state: {
    areaId: '',
    areaName: '',
    rows: [], // [{ widget, entity, on, action }]
    widgets: [], // everything rendered, so a refresh can tear it down
    built: false,
    refreshTimer: null,
    lastRefreshAt: 0,
  },

  onInit(params) {
    let p = params
    if (typeof p === 'string') {
      try {
        p = JSON.parse(p)
      } catch (e) {
        p = {}
      }
    }
    p = p || {}
    this.state.areaId = p.areaId || ''
    this.state.areaName = p.areaName || this.state.areaId
  },

  build() {
    try {
      this.state.loadingText = createWidget(widget.TEXT, {
        x: 0,
        y: px(220),
        w: px(PAGE_W),
        h: px(40),
        text: gettext('loading'),
        text_size: px(28),
        color: COLOR_TEXT,
        align_h: align.CENTER_H,
      })
      this.load()
      this.startAutoRefresh()
    } catch (e) {
      logger.log('area build failed: ' + errStr(e))
      createWidget(widget.TEXT, {
        x: px(MARGIN),
        y: px(200),
        w: px(PAGE_W - MARGIN * 2),
        h: px(120),
        text: 'Startup error: ' + errStr(e),
        text_size: px(22),
        color: 0xe57373,
        align_h: align.CENTER_H,
        text_style: text_style.WRAP,
      })
    }
  },

  /* Same battery policy as the home page: refresh on open, then at most
     once per REFRESH_INTERVAL_MS while the page stays open. */
  startAutoRefresh() {
    if (this.state.refreshTimer !== null) return
    this.state.refreshTimer = setInterval(() => {
      if (Date.now() - (this.state.lastRefreshAt || 0) >= REFRESH_INTERVAL_MS) this.load()
    }, 60000)
  },

  stopAutoRefresh() {
    if (this.state.refreshTimer !== null) {
      clearInterval(this.state.refreshTimer)
      this.state.refreshTimer = null
    }
  },

  load() {
    this.state.lastRefreshAt = Date.now()
    return this.request({ method: 'GET_AREA', params: { areaId: this.state.areaId } })
      .then((data) => this.render(data))
      .catch((error) => {
        logger.log('GET_AREA failed', error)
        this.state.lastRefreshAt = Date.now() // retry no sooner than one interval later
        if (this.state.loadingText) {
          safeDestroy(this.state.loadingText)
          this.state.loadingText = null
        }
        createWidget(widget.TEXT, {
          x: px(MARGIN),
          y: px(220),
          w: px(PAGE_W - MARGIN * 2),
          h: px(80),
          text: gettext('error_connection'),
          text_size: px(24),
          color: 0xe57373,
          align_h: align.CENTER_H,
          text_style: text_style.WRAP,
        })
      })
  },

  destroyRendered() {
    this.state.widgets.forEach((w) => safeDestroy(w))
    this.state.widgets = []
    this.state.rows = []
  },

  add(widgetRef) {
    this.state.widgets.push(widgetRef)
    return widgetRef
  },

  render(data) {
    try {
      this.renderInner(data)
    } catch (e) {
      logger.log('area render failed: ' + errStr(e))
      createWidget(widget.TEXT, {
        x: px(MARGIN),
        y: px(200),
        w: px(PAGE_W - MARGIN * 2),
        h: px(120),
        text: 'Render error: ' + errStr(e),
        text_size: px(22),
        color: 0xe57373,
        align_h: align.CENTER_H,
        text_style: text_style.WRAP,
      })
    }
  },

  renderInner(data) {
    if (this.state.loadingText) {
      safeDestroy(this.state.loadingText)
      this.state.loadingText = null
    }
    if (this.state.built) this.destroyRendered()
    this.state.built = true

    // Title
    this.add(
      createWidget(widget.TEXT, {
        x: px(MARGIN),
        y: px(10),
        w: px(PAGE_W - MARGIN * 2),
        h: px(48),
        text: this.state.areaName,
        text_size: px(30),
        color: COLOR_TEXT,
        align_h: align.CENTER_H,
      })
    )

    const entities = (data && data.entities) || []
    if (!entities.length) {
      this.add(
        createWidget(widget.TEXT, {
          x: px(MARGIN),
          y: px(120),
          w: px(PAGE_W - MARGIN * 2),
          h: px(120),
          text: data && data.error ? gettext('error_connection') : gettext('no_entities'),
          text_size: px(22),
          color: COLOR_SUBTLE,
          align_h: align.CENTER_H,
          text_style: text_style.WRAP,
        })
      )
      return
    }

    // "cached" note when HA was unreachable and we serve the last-good snapshot
    if (data.cached) {
      const mins = Math.max(1, Math.round((data.age || 0) / 60000))
      this.add(
        createWidget(widget.TEXT, {
          x: px(MARGIN),
          y: px(54),
          w: px(PAGE_W - MARGIN * 2),
          h: px(26),
          text: gettext('cached_label') + ' · ' + mins + ' ' + gettext('min_abbrev'),
          text_size: px(18),
          color: COLOR_CACHED,
          align_h: align.CENTER_H,
        })
      )
    }

    const groups = {}
    entities.forEach((e) => {
      const domain = splitEntity(e.e).domain
      if (!groups[domain]) groups[domain] = []
      groups[domain].push(e)
    })

    let y = 72
    let firstGroup = true
    Object.keys(groups)
      .sort()
      .forEach((domain) => {
        if (!firstGroup) y += 12 // visual separation between type groups
        firstGroup = false
        this.add(
          createWidget(widget.TEXT, {
            x: px(MARGIN),
            y: px(y),
            w: px(PAGE_W - MARGIN * 2),
            h: px(HEADER_H),
            text: domainLabel(domain) + ': ' + groups[domain].length,
            text_size: px(26),
            color: 0x80cbc4,
            align_v: align.BOTTOM,
          })
        )
        y += HEADER_H
        groups[domain]
          .sort((a, b) => (a.n > b.n ? 1 : -1))
          .forEach((e) => {
            const actionable = isActionable(e.e)
            const ref = {
              widget: null,
              iconW: null,
              textW: null,
              domain,
              entity: e.e,
              name: e.n,
              state: e.s,
              on: !!e.on,
              actionable,
              lastFire: 0,
              y,
            }
            this.createRow(ref, y)
            this.state.rows.push(ref)
            y += ROW_H + GAP
          })
      })

    // bottom slack: on the round screen the last row would stay clipped at the
    // edge — empty space lets it scroll up to the middle of the screen
    this.add(createWidget(widget.TEXT, { x: 0, y: px(y), w: px(2), h: px(300), text: '' }))

    this.add(createWidget(widget.PAGE_SCROLLBAR, {}))
  },

  // Row = borderless BUTTON + icon TEXT + label TEXT overlays. Buttons cannot
  // offset their built-in text, and the icon font has no latin glyphs, so the
  // label lives in its own TEXT widget with a controlled x. Overlays forward
  // taps too; the guard debounces duplicates if touches reach both layers.
  createRow(ref, y) {
    const color = ref.actionable ? (ref.on ? COLOR_ON : COLOR_OFF) : 0x263238
    const fireOnce = () => {
      const now = Date.now()
      if (now - ref.lastFire < 500) return
      ref.lastFire = now
      // light/climate get a dedicated control card instead of a plain toggle
      if (ref.domain === 'light' || ref.domain === 'climate') {
        // remember where we came from: if the watch recycles the page stack while
        // the card is open, home re-opens this area instead of dumping on the hub
        try {
          localStorage.setStorage({ key: 'ha_nav_return', info: JSON.stringify({ areaId: this.state.areaId, areaName: this.state.areaName, ts: Date.now() }) })
        } catch (e) {}
        push({ url: 'page/device/index.page', params: { entity: ref.entity, name: ref.name } })
        return
      }
      if (ref.actionable) this.fire(ref)
    }
    // scroll-safe tap: rows live in a scrollable container, so a finger that only
    // wanted to scroll still presses and lifts on the row. Fire only when press
    // and release happen at the same vertical position.
    const downY = { v: -1 }
    const onDown = (info) => {
      downY.v = info && info.y !== undefined ? info.y : -1
    }
    const onUp = (info) => {
      const same = downY.v < 0 || !info || info.y === undefined || Math.abs(info.y - downY.v) < 40
      downY.v = -1
      if (same) fireOnce()
    }
    ref.widget = this.add(
      createWidget(widget.BUTTON, {
        x: px(ROW_X),
        y: px(y),
        w: px(PAGE_W - ROW_X * 2),
        h: px(ROW_H),
        radius: px(18),
        normal_color: color,
        press_color: dim(color),
        text: '',
      })
    )
    ref.widget.addEventListener(event.CLICK_DOWN, onDown)
    ref.widget.addEventListener(event.CLICK_UP, onUp)
    const glyph = iconChar(DOMAIN_ICON[ref.domain] || DOMAIN_ICON.default)
    let textX = ROW_X + 16
    if (glyph) {
      ref.iconW = this.add(
        createWidget(widget.TEXT, {
          x: px(ROW_X + 6),
          y: px(y + (ROW_H - 48) / 2),
          w: px(52),
          h: px(48),
          text: glyph,
          text_size: px(34),
          color: ref.actionable ? COLOR_TEXT : COLOR_SUBTLE,
          align_h: align.CENTER_H,
          align_v: align.CENTER_V,
          font: ICON_FONT,
        })
      )
      ref.iconW.addEventListener(event.CLICK_DOWN, onDown)
      ref.iconW.addEventListener(event.CLICK_UP, onUp)
      textX = ROW_X + 66
    }
    ref.textW = this.add(
      createWidget(widget.TEXT, {
        x: px(textX),
        y: px(y),
        w: px(PAGE_W - ROW_X * 2 - textX - 12),
        h: px(ROW_H),
        text: ref.name + '  ·  ' + ref.state,
        text_size: px(22),
        color: COLOR_TEXT,
        align_h: align.LEFT,
        align_v: align.CENTER_V,
        text_style: text_style.ELLIPSIS,
      })
    )
    ref.textW.addEventListener(event.CLICK_DOWN, onDown)
    ref.textW.addEventListener(event.CLICK_UP, onUp)
  },

  repaintRow(ref) {
    const color = ref.on ? COLOR_ON : COLOR_OFF
    ref.widget.setProperty(prop.MORE, {
      x: px(ROW_X),
      y: px(ref.y),
      w: px(PAGE_W - ROW_X * 2),
      h: px(ROW_H),
      radius: px(18),
      normal_color: color,
      press_color: dim(color),
    })
    if (ref.textW) {
      ref.textW.setProperty(prop.MORE, {
        text: ref.name + '  ·  ' + (ref.state || (ref.on ? gettext('state_on') : gettext('state_off'))),
      })
    }
  },

  fire(ref) {
    this.request({ method: 'CALL', params: { entity: ref.entity, action: 'auto' } })
      .then((result) => {
        if (result && result.ok) {
          ref.on = !ref.on
          ref.state = ref.on ? 'on' : 'off'
          this.repaintRow(ref)
        } else {
          logger.log('CALL failed', ref.entity, result && result.error)
        }
      })
      .catch((error) => logger.log('CALL error', error))
  },

  onPause() {
    this.stopAutoRefresh()
  },

  onResume() {
    // back from an opened control card with this page still alive — home must
    // not re-open the area on the next start
    try {
      localStorage.removeStorage({ key: 'ha_nav_return' })
    } catch (e) {}
    if (Date.now() - (this.state.lastRefreshAt || 0) >= REFRESH_INTERVAL_MS) this.load()
    this.startAutoRefresh()
  },

  onDestroy() {
    this.stopAutoRefresh()
    logger.log('area onDestroy')
  },
  })
)

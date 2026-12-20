import { createWidget, widget, align, text_style, prop, deleteWidget, event } from '@zos/ui'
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
import { setScrollMode, SCROLL_MODE_SWIPER_HORIZONTAL, getSwiperIndex, swipeToIndex, SCROLL_ANIMATION_NONE } from '@zos/page'
import { localStorage } from '@zos/storage'
import { push, replace } from '@zos/router'
import { log } from '@zos/utils'
import { BasePage } from '@zeppos/zml/base-page'
import { REFRESH_INTERVAL_MS, GRID_COLS } from '../../utils/config/constants'
import { ICON_FONT, iconChar } from '../../utils/icons'

const logger = log.getLogger('ha-home')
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
const PAGE_H = 480
const MARGIN = 24
const GAP = 12
const GRID_TOP = 72
const CELL_W = (PAGE_W - MARGIN * 2 - GAP) / 2
const CELL_H = 100
// quarter-width grid cell (GEOM 2): 4 columns — 'xs' buttons and slot indexing
const QUARTER_W = (PAGE_W - MARGIN * 2 - GAP * 3) / 4

const COLOR_TEXT = 0xffffff
const COLOR_SUBTLE = 0x9e9e9e
const COLOR_AREA = 0x37474f

function hexColor(value, fallback) {
  const hex = (value || '').replace('#', '')
  const num = parseInt(hex, 16)
  if (!hex || hex.length !== 6 || isNaN(num)) {
    const fb = (fallback || '#546E7A').replace('#', '')
    return parseInt(fb, 16)
  }
  return num
}

function dim(color) {
  const r = ((color >> 16) & 0xff) * 0.65
  const g = ((color >> 8) & 0xff) * 0.65
  const b = (color & 0xff) * 0.65
  return ((r << 16) | (g << 8) | b) & 0xffffff
}

// Geometry of a widget-screen button on the quarter-width grid (GEOM 2):
// slot = quarter-cell index 0..11; 'xs' takes 1 column, 's' spans 2, 'l' the full
// row. A BUTTON widget with a large radius on a wide cell renders as a stretched
// pill, not a circle — 'circle' buttons are shrunk to a square (cell height) and
// centered inside their span. Radius must be in px() units and >= min(w,h)/2 to
// look like a true circle (verified against device firmware in the simulator).
// `legacy` renders configs saved before GEOM 2 (2-column grid) at their old spots.
function buttonGeom(btn, legacy) {
  const slot = btn.slot | 0
  const wide = btn.size === 'l'
  let x
  let y
  let w
  if (legacy) {
    const col = wide ? 0 : slot % 2
    const row = Math.floor(slot / 2)
    x = MARGIN + col * (CELL_W + GAP)
    y = GRID_TOP + row * (CELL_H + GAP)
    w = wide ? PAGE_W - MARGIN * 2 : CELL_W
  } else {
    const col = wide ? 0 : slot % GRID_COLS
    const row = Math.floor(slot / GRID_COLS)
    x = MARGIN + col * (QUARTER_W + GAP)
    y = GRID_TOP + row * (CELL_H + GAP)
    w = wide ? PAGE_W - MARGIN * 2 : btn.size === 'xs' ? QUARTER_W : QUARTER_W * 2 + GAP
  }
  let radius
  if (btn.shape === 'circle') {
    const span = w
    w = Math.min(span, CELL_H)
    x += Math.floor((span - w) / 2)
    radius = px(Math.ceil(w / 2))
  } else if (btn.shape === 'round') {
    radius = px(24)
  } else {
    radius = px(6)
  }
  return { x, y, w, h: CELL_H, radius }
}

Page(
  BasePage({
  state: {
    hub: null,
    buttonWidgets: [], // [{ widget, cfg, on }]
    built: false,
    refreshTimer: null,
  },

  onInit() {
    logger.log('home onInit')
    // where the user was when the app last left foreground (widget screen index,
    // getSwiperIndex is 1-based) and whether to re-open an area after a card
    try {
      const idx = parseInt(localStorage.getStorage({ key: 'ha_home_swiper' }), 10)
      this.state.restoreIdx = isNaN(idx) ? -1 : idx
    } catch (e) {
      this.state.restoreIdx = -1
    }
    try {
      const raw = localStorage.getStorage({ key: 'ha_nav_return' })
      if (raw) {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
        if (parsed && parsed.areaId && (!parsed.ts || Date.now() - parsed.ts < 45000)) this.state.navReturn = parsed
      }
    } catch (e) {}
  },

  build() {
    try {
      logger.log('build:start')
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
      logger.log('build:loading-shown')
      this.refresh()
      this.startAutoRefresh()
    } catch (e) {
      // never leave a black screen: surface startup failures on the display
      logger.log('build failed', e && e.message)
      createWidget(widget.TEXT, {
        x: px(MARGIN),
        y: px(200),
        w: px(PAGE_W - MARGIN * 2),
        h: px(120),
        text: 'Startup error: ' + ((e && e.message) || e),
        text_size: px(22),
        color: 0xe57373,
        align_h: align.CENTER_H,
        text_style: text_style.WRAP,
      })
    }
  },

  /* Battery policy: refresh at most once per REFRESH_INTERVAL_MS while open;
     Zepp OS forbids background network, so this foreground timer is the only
     periodic refresh. Screen off / app hidden -> no timer cost anyway. */
  startAutoRefresh() {
    if (this.state.refreshTimer !== null) return
    this.state.refreshTimer = setInterval(() => {
      const hub = this.state.hub
      if (!hub) return
      const age = Date.now() - (this.state.lastRefreshAt || 0)
      if (age >= REFRESH_INTERVAL_MS) this.refresh()
    }, 60000)
  },

  stopAutoRefresh() {
    if (this.state.refreshTimer !== null) {
      clearInterval(this.state.refreshTimer)
      this.state.refreshTimer = null
    }
  },

  refresh() {
    this.state.lastRefreshAt = Date.now()
    return this.request({ method: 'GET_HUB' })
      .then((data) => {
        logger.log(
          'hub response',
          (data && data.error) || 'ok',
          'states=' + ((data && data.states && data.states.length) || 0)
        )
        this.state.hub = data
        if (this.state.built) this.paintLiveStates(data)
        else this.render()
      })
      .catch((error) => {
        logger.log('GET_HUB failed: ' + errStr(error))
        // a failed attempt still counts for the refresh gate: retry no sooner
        // than one interval later instead of hammering a dead HA
        this.state.lastRefreshAt = Date.now()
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

  // After the swiper exists, a refresh only repaints button colors + status
  // text in place (re-rendering would tear down widgets mid-swipe).
  paintLiveStates(hub) {
    // setProperty on native widgets can throw on some firmwares; a repaint
    // failure must not be mistaken for a connection error
    try {
      const statesById = {}
      ;(hub.states || []).forEach((s) => (statesById[s.e] = s))
      this.state.buttonWidgets.forEach((ref) => {
        const st = statesById[ref.cfg.entity]
        const on = st ? !!st.on : ref.on
        if (on !== ref.on) {
          ref.on = on
          this.repaintButton(ref)
        }
      })
      this.updateStatusLine(hub)
    } catch (e) {
      logger.log('paintLiveStates failed: ' + errStr(e))
    }
  },

  /* ----------------------------- rendering ----------------------------- */

  render() {
    try {
      this.renderInner()
    } catch (error) {
      logger.log('render failed: ' + errStr(error))
      if (this.state.loadingText) {
        safeDestroy(this.state.loadingText)
        this.state.loadingText = null
      }
      createWidget(widget.TEXT, {
        x: px(MARGIN),
        y: px(200),
        w: px(PAGE_W - MARGIN * 2),
        h: px(120),
        text: 'Render error: ' + errStr(error),
        text_size: px(22),
        color: 0xe57373,
        align_h: align.CENTER_H,
        text_style: text_style.WRAP,
      })
    }
  },

  renderInner() {
    const hub = this.state.hub
    if (!hub) return
    logger.log('render:start d=' + typeof deleteWidget + ' c=' + typeof createWidget)
    this.state.built = true
    if (this.state.loadingText) {
      safeDestroy(this.state.loadingText)
      this.state.loadingText = null
    }
    logger.log('render:loading-removed')

    const config = hub.config || { screens: [] }
    // configs saved before the quarter-grid (GEOM 2) keep their legacy slot semantics
    this.state.legacyGeom = !config.geom
    const screens = (config.screens || []).filter((s) => s.enabled)
    const pageCount = 1 + screens.length
    this.state.pageCount = pageCount

    try {
      setScrollMode({
        mode: SCROLL_MODE_SWIPER_HORIZONTAL,
        options: { width: px(PAGE_W), count: pageCount },
      })
    } catch (e) {
      logger.log('setScrollMode failed: ' + errStr(e))
    }
    logger.log('render:scrollmode')

    this.renderHubPage(hub)
    logger.log('render:hub')
    screens.forEach((screen, i) => this.renderScreenPage(screen, i + 1, hub))
    logger.log('render:screens')

    try {
      // Docs: select_src/unselect_src are REQUIRED params; total/cur_index do
      // not exist in the API (dots count comes from setScrollMode count).
      if (pageCount > 1) {
        createWidget(widget.PAGE_INDICATOR, {
          x: 0,
          y: px(PAGE_H - 26),
          w: px(PAGE_W),
          h: px(12),
          align_h: align.CENTER_H,
          h_space: 8,
          select_src: 'image/dot-on.png',
          unselect_src: 'image/dot-off.png',
        })
      }
    } catch (e) {
      logger.log('indicator failed: ' + errStr(e))
    }
    // reopen where the user was: last widget screen, or the area a control card
    // was opened from (set when the page stack did not survive the card)
    this.restoreSwiper(this.state.restoreIdx)
    this.state.restoreIdx = -1
    if (this.state.navReturn) {
      const target = this.state.navReturn
      this.state.navReturn = null
      logger.log('navReturn -> ' + target.areaId)
      push({ url: 'page/area/index.page', params: { areaId: target.areaId, areaName: target.areaName } })
    }
    logger.log('render:done')
  },

  // Restore the swiper to a saved 1-based page index (getSwiperIndex is 1-based,
  // swipeToIndex is 0-based). Used both after a full rebuild (renderInner) and on
  // onResume when the page survived the card and was NOT rebuilt — in that case the
  // live swiper silently resets to page 0, so we must re-assert the saved position.
  restoreSwiper(idx) {
    const pageCount = this.state.pageCount || 0
    try {
      if (pageCount > 1 && idx > 1 && idx <= pageCount) {
        swipeToIndex({ index: idx - 1, animation: SCROLL_ANIMATION_NONE })
        // the call can be ignored until the swiper is fully laid out — re-assert once
        setTimeout(() => {
          try {
            swipeToIndex({ index: idx - 1, animation: SCROLL_ANIMATION_NONE })
          } catch (e) {}
        }, 300)
      }
    } catch (e) {
      logger.log('swipeToIndex failed: ' + errStr(e))
    }
  },

  // read the last saved widget-screen position from storage (1-based)
  savedSwiperIdx() {
    try {
      const idx = parseInt(localStorage.getStorage({ key: 'ha_home_swiper' }), 10)
      return isNaN(idx) ? -1 : idx
    } catch (e) {
      return -1
    }
  },

  newPageContainer(pageIndex) {
    return createWidget(widget.VIEW_CONTAINER, {
      x: 0,
      y: 0,
      w: px(PAGE_W),
      h: px(PAGE_H),
      scroll_enable: 1,
      page: pageIndex,
    })
  },

  renderHubPage(hub) {
    const container = this.newPageContainer(0)
    logger.log('hub:container')
    const st = this.computeStatus(hub)

    container.createWidget(widget.TEXT, {
      x: 0,
      y: px(16),
      w: px(PAGE_W),
      h: px(44),
      text: gettext('home_title'),
      text_size: px(32),
      color: COLOR_TEXT,
      align_h: align.CENTER_H,
    })
    logger.log('hub:title')
    this.state.statusRef = container.createWidget(widget.TEXT, {
      x: px(MARGIN),
      y: px(64),
      w: px(PAGE_W - MARGIN * 2),
      h: px(32),
      text: st.text,
      text_size: px(20),
      color: st.color,
      align_h: align.CENTER_H,
      text_style: text_style.ELLIPSIS,
    })
    logger.log('hub:status')

    const enabledAreas = Object.keys((hub.config && hub.config.areas) || {}).filter(
      (id) => (hub.config.areas[id] || {}).enabled
    )
    if (!enabledAreas.length) {
      container.createWidget(widget.TEXT, {
        x: px(MARGIN),
        y: px(140),
        w: px(PAGE_W - MARGIN * 2),
        h: px(120),
        text: gettext('no_areas_hint'),
        text_size: px(22),
        color: COLOR_SUBTLE,
        align_h: align.CENTER_H,
        text_style: text_style.WRAP,
      })
      logger.log('hub:hint')
      return
    }

    let y = 120
    enabledAreas.forEach((areaId) => {
      const areaCfg = hub.config && hub.config.areas ? hub.config.areas[areaId] : null
      const customName = areaCfg && areaCfg.name
      const name =
        customName ||
        (areaId === '__none__' ? gettext('area_none') : (hub.areaNames && hub.areaNames[areaId]) || areaId)
      // inset like the area rows (round screen clips full-width buttons) and
      // scroll-safe tap: press+release at the same place only
      const areaBtn = container.createWidget(widget.BUTTON, {
        x: px(56),
        y: px(y),
        w: px(PAGE_W - 112),
        h: px(88),
        radius: px(20),
        normal_color: COLOR_AREA,
        press_color: dim(COLOR_AREA),
        text: name,
        text_size: px(26),
        color: COLOR_TEXT,
        text_w: px(PAGE_W - 112 - 20),
      })
      const downY = { v: -1 }
      areaBtn.addEventListener(event.CLICK_DOWN, (info) => {
        downY.v = info && info.y !== undefined ? info.y : -1
      })
      areaBtn.addEventListener(event.CLICK_UP, (info) => {
        const same = downY.v < 0 || !info || info.y === undefined || Math.abs(info.y - downY.v) < 40
        downY.v = -1
        if (same) push({ url: 'page/area/index.page', params: { areaId: areaId, areaName: name } })
      })
      y += 88 + GAP
    })
    // bottom slack so the last area button can scroll to the middle of the screen
    if (enabledAreas.length) {
      container.createWidget(widget.TEXT, { x: 0, y: px(y), w: px(2), h: px(260), text: '' })
    }
  },

  renderScreenPage(screen, pageIndex, hub) {
    logger.log('screen:start ' + pageIndex)
    const container = this.newPageContainer(pageIndex)
    container.createWidget(widget.TEXT, {
      x: 0,
      y: px(14),
      w: px(PAGE_W),
      h: px(44),
      text: screen.name || gettext('screen') + ' ' + (screen.id + 1),
      text_size: px(28),
      color: COLOR_TEXT,
      align_h: align.CENTER_H,
    })

    const statesById = {}
    ;(hub.states || []).forEach((s) => (statesById[s.e] = s))

    if (!(screen.buttons || []).length) {
      container.createWidget(widget.TEXT, {
        x: px(MARGIN),
        y: px(140),
        w: px(PAGE_W - MARGIN * 2),
        h: px(120),
        text: gettext('no_buttons_hint'),
        text_size: px(22),
        color: COLOR_SUBTLE,
        align_h: align.CENTER_H,
        text_style: 1,
      })
      return
    }

    screen.buttons.forEach((btn) => {
      const g = buttonGeom(btn, this.state.legacyGeom)
      const st = statesById[btn.entity]
      const ref = {
        cfg: btn,
        on: st ? !!st.on : false,
        widget: null,
        lastFire: 0,
      }
      // overlays may or may not pass touches through to the button depending on
      // the firmware build, so every tap target calls fireOnce and the guard
      // debounces duplicate deliveries of the same tap
      const fireOnce = () => {
        const now = Date.now()
        if (now - ref.lastFire < 500) return
        ref.lastFire = now
        this.fireButton(ref)
      }
      const icon = iconChar(btn.icon)
      const normal = hexColor(ref.on ? btn.colorOn : btn.colorOff, '#546E7A')
      ref.widget = container.createWidget(widget.BUTTON, {
        x: px(g.x),
        y: px(g.y),
        w: px(g.w),
        h: px(g.h),
        radius: g.radius,
        normal_color: normal,
        press_color: dim(normal),
        text: icon ? '' : btn.label || (st && st.n) || btn.entity,
        text_size: px(24),
        color: COLOR_TEXT,
        text_w: px(g.w - 16),
        click_func: fireOnce,
      })
      if (icon) {
        const hasLabel = !!btn.label
        // On circle buttons (a ~100x100 square) the wide-cell icon/label stack
        // sits too high and labels spill over the round edge — use a compact
        // vertically-centered stack instead. align_v CENTER_V keeps the glyph
        // truly centered inside its band on all firmware builds.
        const circle = btn.shape === 'circle'
        const iconText = container.createWidget(widget.TEXT, {
          x: px(g.x),
          y: px(circle ? (hasLabel ? g.y + 20 : g.y) : g.y + (hasLabel ? 4 : 22)),
          w: px(g.w),
          h: px(circle ? (hasLabel ? 36 : g.h) : hasLabel ? 52 : 56),
          text: icon,
          text_size: px(circle && hasLabel ? 36 : hasLabel ? 40 : 44),
          color: COLOR_TEXT,
          align_h: align.CENTER_H,
          align_v: align.CENTER_V,
          font: ICON_FONT,
        })
        iconText.addEventListener(event.CLICK_DOWN, fireOnce)
        if (hasLabel) {
          const labelText = container.createWidget(widget.TEXT, {
            x: px(circle ? g.x + 6 : g.x + 4),
            y: px(circle ? g.y + 56 : g.y + 60),
            w: px(circle ? g.w - 12 : g.w - 8),
            h: px(circle ? 28 : 32),
            text: btn.label,
            text_size: px(circle ? 13 : 20),
            color: COLOR_TEXT,
            align_h: align.CENTER_H,
            align_v: align.CENTER_V,
            text_style: text_style.ELLIPSIS,
          })
          labelText.addEventListener(event.CLICK_DOWN, fireOnce)
        }
      }
      this.state.buttonWidgets.push(ref)
    })
  },

  computeStatus(hub) {
    if (hub.cached) {
      const mins = Math.max(1, Math.round((hub.age || 0) / 60000))
      return {
        text: gettext('cached_label') + ' · ' + mins + ' ' + gettext('min_abbrev'),
        color: 0xffb74d,
      }
    }
    const status = hub.status
    if (status && status.ok) {
      return { text: gettext('connected') + (status.version ? ' v' + status.version : ''), color: 0x81c784 }
    }
    if (status && status.message) {
      return { text: gettext('error_connection') + ': ' + status.message, color: 0xe57373 }
    }
    return { text: gettext('not_configured'), color: 0xe57373 }
  },

  updateStatusLine(hub) {
    if (!this.state.statusRef) return
    const st = this.computeStatus(hub)
    this.state.statusRef.setProperty(prop.MORE, { text: st.text, color: st.color })
  },

  repaintButton(ref) {
    const btn = ref.cfg
    const normal = hexColor(ref.on ? btn.colorOn : btn.colorOff, '#546E7A')
    const g = buttonGeom(btn)
    ref.widget.setProperty(prop.MORE, {
      x: px(g.x),
      y: px(g.y),
      w: px(g.w),
      h: px(g.h),
      radius: g.radius,
      normal_color: normal,
      press_color: dim(normal),
    })
  },

  fireButton(ref) {
    const action = ref.cfg.action || 'auto'
    // card actions open the light/climate control card instead of calling HA
    if (action === 'card_light' || action === 'card_climate') {
      // The page stack may not survive the card; record where to come back to
      // right now (onPause is not guaranteed on push, but getSwiperIndex is
      // reliable at this moment).
      try {
        let cur = getSwiperIndex()
        if (cur && typeof cur === 'object') cur = cur.index
        if (typeof cur === 'number') localStorage.setStorage({ key: 'ha_home_swiper', info: String(cur) })
      } catch (e) {}
      this.state.cardOpen = true
      push({
        url: 'page/device/index.page',
        params: {
          entity: ref.cfg.entity,
          name: ref.cfg.label || ref.cfg.entity,
          card: action === 'card_light' ? 'light' : 'climate',
        },
      })
      return
    }
    this.request({
      method: 'CALL',
      params: { entity: ref.cfg.entity, action },
    })
      .then((result) => {
        if (result && result.ok) {
          ref.on = !ref.on
          this.repaintButton(ref)
        } else {
          logger.log('CALL failed', ref.cfg.entity, result && result.error)
        }
      })
      .catch((error) => logger.log('CALL error', error))
  },

  onCall(data) {
    if (data && data.method === 'config.changed') {
      // config changed in the Zepp App -> rebuild the swiper from scratch
      replace({ url: 'page/home/index.page' })
    } else if (data && data.method === 'status.changed') {
      const hub = Object.assign({}, this.state.hub, { status: data.params })
      this.state.hub = hub
      this.updateStatusLine(hub)
    }
  },

  onPause() {
    this.stopAutoRefresh()
    try {
      let cur = getSwiperIndex()
      if (cur && typeof cur === 'object') cur = cur.index
      if (typeof cur === 'number') localStorage.setStorage({ key: 'ha_home_swiper', info: String(cur) })
    } catch (e) {}
  },

  onResume() {
    // returning from an opened control card: button states may have changed there
    if (this.state.cardOpen) {
      this.state.cardOpen = false
      // the page survived the card, so renderInner did NOT run — the live swiper
      // has reset to page 0; re-assert the widget screen we opened the card from
      this.restoreSwiper(this.savedSwiperIdx())
      this.refresh()
      this.startAutoRefresh()
      return
    }
    // returning to the page: refresh now if the data has aged past the interval
    if (Date.now() - (this.state.lastRefreshAt || 0) >= REFRESH_INTERVAL_MS) this.refresh()
    this.startAutoRefresh()
  },

  onDestroy() {
    this.stopAutoRefresh()
    logger.log('home onDestroy')
  },
  })
)

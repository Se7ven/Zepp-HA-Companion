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
import { log } from '@zos/utils'
import { BasePage } from '@zeppos/zml/base-page'
import { splitEntity } from '../../utils/ha'
import { REFRESH_INTERVAL_MS } from '../../utils/config/constants'

const logger = log.getLogger('ha-device')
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
const CARD_W = PAGE_W - MARGIN * 2
const SIDE_W = 110 // −/+ button width
const GAP = 12
const ROW_H = 96

const COLOR_TEXT = 0xffffff
const COLOR_SUBTLE = 0x9e9e9e
const COLOR_ON = 0x43a047
const COLOR_OFF = 0x37474f
const COLOR_ACCENT = 0x263238

function dim(color) {
  const r = ((color >> 16) & 0xff) * 0.65
  const g = ((color >> 8) & 0xff) * 0.65
  const b = (color & 0xff) * 0.65
  return ((r << 16) | (g << 8) | b) & 0xffffff
}

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v
}

function round1(v) {
  return Math.round(v * 10) / 10
}

function fmtTemp(v) {
  return (round1(v) + '').replace('.', ',') + '°'
}

Page(
  BasePage({
  state: {
    entity: '',
    name: '',
    domain: '',
    dev: null,
    widgets: [],
    built: false,
    busy: false, // one in-flight HA call at a time (Bluetooth channel)
    refs: {},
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
    this.state.entity = p.entity || ''
    this.state.name = p.name || this.state.entity
    this.state.domain = splitEntity(this.state.entity).domain
    // widget buttons can force a specific card layout ('light'/'climate');
    // from the area list the card is chosen by the entity domain
    this.state.card = p.card || ''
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
      logger.log('device build failed: ' + errStr(e))
      createWidget(widget.TEXT, {
        x: px(MARGIN),
        y: px(200),
        w: px(CARD_W),
        h: px(120),
        text: 'Startup error: ' + errStr(e),
        text_size: px(22),
        color: 0xe57373,
        align_h: align.CENTER_H,
        text_style: text_style.WRAP,
      })
    }
  },

  /* Battery policy as elsewhere: refresh on open + at most once per interval. */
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
    return this.request({ method: 'GET_DEVICE', params: { entity: this.state.entity } })
      .then((data) => {
        if (data && data.dev) {
          this.state.dev = data.dev
          this.render()
        } else {
          this.showError((data && data.error) || 'NO_DATA')
        }
      })
      .catch((error) => {
        logger.log('GET_DEVICE failed', error)
        this.showError(errStr(error))
      })
  },

  showError(text) {
    this.destroyRendered()
    this.state.built = true
    this.add(
      createWidget(widget.TEXT, {
        x: px(MARGIN),
        y: px(200),
        w: px(CARD_W),
        h: px(120),
        text: gettext('error_connection'),
        text_size: px(24),
        color: 0xe57373,
        align_h: align.CENTER_H,
        text_style: text_style.WRAP,
      })
    )
    logger.log('device error: ' + text)
  },

  destroyRendered() {
    this.state.widgets.forEach((w) => safeDestroy(w))
    this.state.widgets = []
    this.state.refs = {}
  },

  add(widgetRef) {
    this.state.widgets.push(widgetRef)
    return widgetRef
  },

  render() {
    try {
      this.renderInner()
    } catch (e) {
      logger.log('device render failed: ' + errStr(e))
      createWidget(widget.TEXT, {
        x: px(MARGIN),
        y: px(200),
        w: px(CARD_W),
        h: px(120),
        text: 'Render error: ' + errStr(e),
        text_size: px(22),
        color: 0xe57373,
        align_h: align.CENTER_H,
        text_style: text_style.WRAP,
      })
    }
  },

  renderInner() {
    if (this.state.loadingText) {
      safeDestroy(this.state.loadingText)
      this.state.loadingText = null
    }
    if (this.state.built) this.destroyRendered()
    this.state.built = true

    const dev = this.state.dev
    const domain = this.state.domain

    // Header: entity name + small state line
    this.add(
      createWidget(widget.TEXT, {
        x: px(MARGIN),
        y: px(8),
        w: px(CARD_W),
        h: px(40),
        text: dev.n || this.state.name,
        text_size: px(28),
        color: COLOR_TEXT,
        align_h: align.CENTER_H,
        text_style: text_style.ELLIPSIS,
      })
    )
    let sub = dev.s || ''
    if (domain === 'climate' && dev.a.cur !== undefined) sub = '≈ ' + fmtTemp(dev.a.cur)
    this.add(
      createWidget(widget.TEXT, {
        x: px(MARGIN),
        y: px(46),
        w: px(CARD_W),
        h: px(24),
        text: sub,
        text_size: px(18),
        color: COLOR_SUBTLE,
        align_h: align.CENTER_H,
      })
    )

    const card = this.state.card || domain
    if (card === 'light') this.renderLight(dev)
    else if (card === 'climate') this.renderClimate(dev)
    else this.renderGeneric(dev)
  },

  /* ------------------------- card builders -------------------------- */

  // light card, 3 rows:
  //  1) brightness -/+   2) color temperature -/+   3) one on/off button
  renderLight(dev) {
    this.valueButtonRow(gettext('lbl_brightness'), this.brightnessText(dev),
      () => this.stepBrightness(dev, -10), () => this.stepBrightness(dev, 10), 76)
    this.valueButtonRow(gettext('lbl_color_temp'), this.colorTempText(dev),
      () => this.stepColorTemp(dev, -200), () => this.stepColorTemp(dev, 200), 76 + ROW_H + GAP)
    this.powerButton(dev, 76 + (ROW_H + GAP) * 2)
  },

  // climate card, 2 rows:
  //  1) target temperature -/+   2) modes: on / off / auto
  renderClimate(dev) {
    this.valueButtonRow('', this.targetTempText(dev),
      () => this.stepTemp(dev, -1), () => this.stepTemp(dev, 1), 76, 36)
    this.modeButtons(dev, 76 + ROW_H + GAP)
  },

  renderGeneric(dev) {
    this.powerButton(dev, 120)
  },

  // [ − ] label · value [ + ]
  valueButtonRow(label, valueText, onMinus, onPlus, y, valueSize) {
    this.stepButton('-', MARGIN, y, onMinus)
    this.stepButton('+', MARGIN + CARD_W - SIDE_W, y, onPlus)
    const w = CARD_W - SIDE_W * 2 - GAP * 2
    const text = label ? label + '\n' + valueText : valueText
    this.state.refs.valueText = this.add(
      createWidget(widget.TEXT, {
        x: px(MARGIN + SIDE_W + GAP),
        y: px(y),
        w: px(w),
        h: px(ROW_H),
        text,
        text_size: px(valueSize || 24),
        color: COLOR_TEXT,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text_style: text_style.WRAP,
      })
    )
  },

  stepButton(symbol, x, y, onClick) {
    const w = this.add(
      createWidget(widget.BUTTON, {
        x: px(x),
        y: px(y),
        w: px(SIDE_W),
        h: px(ROW_H),
        radius: px(20),
        normal_color: COLOR_ACCENT,
        press_color: dim(COLOR_ACCENT),
        text: symbol,
        text_size: px(44),
        color: COLOR_TEXT,
        click_func: () => onClick(),
      })
    )
    return w
  },

  powerButton(dev, y) {
    const on = dev.on
    const color = on ? COLOR_ON : COLOR_OFF
    this.state.refs.powerBtn = this.add(
      createWidget(widget.BUTTON, {
        x: px(MARGIN),
        y: px(y),
        w: px(CARD_W),
        h: px(ROW_H + 4),
        radius: px(24),
        normal_color: color,
        press_color: dim(color),
        text: on ? gettext('card_on') : gettext('card_off'),
        text_size: px(30),
        color: COLOR_TEXT,
        click_func: () => {
          if (this.state.busy) return
          this.state.busy = true
          this.request({ method: 'CALL', params: { entity: this.state.entity, action: 'auto' } })
            .then((r) => {
              if (r && r.ok) {
                this.state.dev.on = !this.state.dev.on
                this.state.dev.s = this.state.dev.on ? 'on' : 'off'
                this.repaintedPower()
                this.reloadSoon()
              } else {
                logger.log('power failed', r && r.error)
              }
            })
            .catch((e) => logger.log('power error', e))
            .then(() => {
              this.state.busy = false
            })
        },
      })
    )
  },

  repaintedPower() {
    const ref = this.state.refs.powerBtn
    if (!ref) return
    const on = this.state.dev.on
    const color = on ? COLOR_ON : COLOR_OFF
    ref.setProperty(prop.MORE, {
      normal_color: color,
      press_color: dim(color),
      text: on ? gettext('card_on') : gettext('card_off'),
    })
  },

  modeButtons(dev, y) {
    const modes = ['on', 'off', 'auto']
    const active = this.activeMode(dev)
    const w = Math.floor((CARD_W - GAP * 2) / 3)
    this.state.refs.modeBtns = []
    modes.forEach((m, i) => {
      const isActive = m === active
      const color = isActive ? COLOR_ON : COLOR_OFF
      const btn = this.add(
        createWidget(widget.BUTTON, {
          x: px(MARGIN + i * (w + GAP)),
          y: px(y),
          w: px(w),
          h: px(ROW_H),
          radius: px(20),
          normal_color: color,
          press_color: dim(color),
          text: gettext(m === 'on' ? 'card_mode_on' : m === 'off' ? 'card_mode_off' : 'card_mode_auto'),
          text_size: px(24),
          color: COLOR_TEXT,
          click_func: () => this.setHvacMode(m),
        })
      )
      this.state.refs.modeBtns.push(btn)
    })
  },

  // highlight: off -> off button; auto -> auto; any other hvac mode -> on
  activeMode(dev) {
    const s = dev.s || ''
    if (s === 'off') return 'off'
    if (s === 'auto') return 'auto'
    return 'on'
  },

  repaintModes() {
    const btns = this.state.refs.modeBtns
    if (!btns) return
    const active = this.activeMode(this.state.dev)
    const modes = ['on', 'off', 'auto']
    btns.forEach((btn, i) => {
      const color = modes[i] === active ? COLOR_ON : COLOR_OFF
      btn.setProperty(prop.MORE, { normal_color: color, press_color: dim(color) })
    })
  },

  /* ----------------------------- logic ------------------------------ */

  // Single-flight service call: repaint optimistically, then re-sync from HA.
  fire(service, data, onOptimistic) {
    if (this.state.busy) return
    this.state.busy = true
    if (onOptimistic) {
      try {
        onOptimistic()
      } catch (e) {
        logger.log('optimistic paint failed: ' + errStr(e))
      }
    }
    this.request({ method: 'CALL_SERVICE', params: { service, data } })
      .then((r) => {
        if (r && r.ok) {
          this.reloadSoon()
        } else {
          logger.log('service failed', service, r && r.error)
          this.load() // revert the optimistic label to the real state
        }
      })
      .catch((e) => {
        logger.log('service error', service, e)
        this.load()
      })
      .then(() => {
        this.state.busy = false
      })
  },

  // HA state propagation takes a beat; re-read shortly after a successful call
  reloadSoon() {
    setTimeout(() => this.load(), 500)
  },

  setValueText(text) {
    const ref = this.state.refs.valueText
    if (!ref) return
    ref.setProperty(prop.MORE, { text })
  },

  /* ---- light: brightness ---- */
  brightnessValue(dev) {
    const a = dev.a || {}
    if (typeof a.bpc === 'number') return a.bpc
    if (typeof a.br === 'number') return Math.round(a.br / 2.55)
    return null
  },
  brightnessText(dev) {
    const v = this.brightnessValue(dev)
    return (v === null ? '—' : v + ' %')
  },
  stepBrightness(dev, delta) {
    const cur = this.brightnessValue(dev)
    const base = cur === null ? (delta < 0 ? 10 : 50) : cur
    const next = clamp(base + delta, 1, 100)
    this.setValueText(gettext('lbl_brightness') + '\n' + next + ' %')
    this.fire('light.turn_on', { entity_id: this.state.entity, brightness_pct: next }, null)
    dev.a.bpc = next // keep the page model in sync for chained taps
  },

  /* ---- light: color temperature ---- */
  colorTempValue(dev) {
    const a = dev.a || {}
    if (typeof a.ctk === 'number') return a.ctk
    if (typeof a.ct === 'number' && a.ct > 0) return Math.round(1e6 / a.ct)
    return null
  },
  colorTempRange(dev) {
    const a = dev.a || {}
    let min = typeof a.ctmin === 'number' ? a.ctmin : typeof a.mmax === 'number' ? Math.round(1e6 / a.mmax) : 2000
    let max = typeof a.ctmax === 'number' ? a.ctmax : typeof a.mmin === 'number' ? Math.round(1e6 / a.mmin) : 6500
    if (min > max) {
      const t = min
      min = max
      max = t
    }
    return { min, max }
  },
  colorTempText(dev) {
    const v = this.colorTempValue(dev)
    return v === null ? '—' : v + ' K'
  },
  stepColorTemp(dev, delta) {
    const range = this.colorTempRange(dev)
    const cur = this.colorTempValue(dev)
    const base = cur === null ? 4000 : cur
    const next = clamp(base + delta, range.min, range.max)
    this.setValueText(gettext('lbl_color_temp') + '\n' + next + ' K')
    this.fire('light.turn_on', { entity_id: this.state.entity, color_temp_kelvin: next }, null)
    dev.a.ctk = next
  },

  /* ---- climate: target temperature ---- */
  targetValue(dev) {
    const a = dev.a || {}
    if (typeof a.tgt === 'number') return a.tgt
    if (typeof a.tl === 'number') return a.tl
    return null
  },
  targetTempText(dev) {
    const v = this.targetValue(dev)
    return v === null ? '—' : fmtTemp(v)
  },
  stepTemp(dev, delta) {
    const a = dev.a || {}
    const step = typeof a.step === 'number' && a.step > 0 ? a.step : 1
    const min = typeof a.tmin === 'number' ? a.tmin : 7
    const max = typeof a.tmax === 'number' ? a.tmax : 35
    const cur = this.targetValue(dev)
    const base = cur === null ? 21 : cur
    const next = clamp(round1(base + delta * step), min, max)
    this.setValueText(fmtTemp(next))
    this.fire('climate.set_temperature', { entity_id: this.state.entity, temperature: next }, null)
    dev.a.tgt = next
  },

  setHvacMode(mode) {
    const dev = this.state.dev
    const a = dev.a || {}
    const modes = Array.isArray(a.modes) ? a.modes : []
    let hvac
    if (mode === 'off') hvac = 'off'
    else if (mode === 'auto') hvac = modes.indexOf('auto') >= 0 ? 'auto' : modes.find((m) => m !== 'off') || 'auto'
    else hvac = modes.indexOf('heat') >= 0 ? 'heat' : modes.find((m) => m !== 'off' && m !== 'auto') || modes.find((m) => m !== 'off') || 'heat'
    // optimistic highlight
    dev.s = mode === 'on' ? hvac : mode
    this.repaintModes()
    this.fire('climate.set_hvac_mode', { entity_id: this.state.entity, hvac_mode: hvac }, null)
  },

  onPause() {
    this.stopAutoRefresh()
  },

  onResume() {
    if (Date.now() - (this.state.lastRefreshAt || 0) >= REFRESH_INTERVAL_MS) this.load()
    this.startAutoRefresh()
  },

  onDestroy() {
    this.stopAutoRefresh()
    logger.log('device onDestroy')
  },
  })
)

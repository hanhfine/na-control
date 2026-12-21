// The desktop look of the pane: flat rows, line icons, one accent colour.

export const ROW_PX = 24
/** Width of the icon column at the left of every row. */
export const LEAD_PX = 38

export const COLORS = {
  accent: '#3b82f6',
  muted: '#85858c',
  urgent: '#e5484d',
  hover: '#8080801f',
  active: '#4b8ef01f',
  edge: '#80808040',
} as const

// Strokes on a 24-unit grid.
const ICONS = {
  bot: '<rect x="4" y="8" width="16" height="12" rx="2"/><path d="M12 8V4H8M2 14h2M20 14h2M9 13v2M15 13v2"/>',
  play: '<path d="M7 4.500 19 12 7 19.500z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7.500v5M12 16.200v.1"/>',
  undo: '<path d="M4 9h10a5.500 5.500 0 0 1 0 11h-4M8 5 4 9l4 4"/>',
  check: '<path d="m5 12.500 4.500 4.500L19 7.500"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  relay: '<path d="M5 12.500a10 10 0 0 1 14 0M8.500 16a5 5 0 0 1 7 0M12 19.500v.1"/>',
  spin: '<path d="M12 3a9 9 0 1 0 9 9"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1.2s" repeatCount="indefinite"/></path>',
} as const

export type Icon = keyof typeof ICONS

/** An icon of 16 px, centred in a box `width` wide and one row high. */
export const iconSvg = (icon: Icon, color: string, width = ROW_PX) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${ROW_PX}" viewBox="0 0 ${width} ${ROW_PX}"><g transform="translate(${(width - 16) / 2} ${(ROW_PX - 16) / 2}) scale(${16 / 24})" fill="none" stroke="${color}" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${ICONS[icon]}</g></svg>`

/** A thin rule, wider than any pane: the Box around it cuts it. */
export const RULE_PX = 4000
export const RULE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="${RULE_PX}" height="1" viewBox="0 0 ${RULE_PX} 1"><rect width="${RULE_PX}" height="1" fill="${COLORS.edge}"/></svg>`

/** What stands for an icon where no `Svg` is drawn, as on a terminal. */
export const GLYPHS: Record<Icon, string> = {
  bot: '■', play: '▶', clock: '○',
  alert: '!', undo: '↩', check: '✓', close: '×', relay: '●', spin: '◐',
}

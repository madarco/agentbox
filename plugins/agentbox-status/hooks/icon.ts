/** The AgentBox icon, drawn by the surfaces that take an Svg. */
export const ICON_SVG =
  '<svg width="385" height="382" viewBox="0 0 385 382" fill="none" xmlns="http://www.w3.org/2000/svg">' +
  '<path d="M325 16H59C35.804 16 17 34.804 17 58V324C17 347.196 35.804 366 59 366H325C348.196 366 367 347.196 367 324V58C367 34.804 348.196 16 325 16Z" fill="#F6F6F3" stroke="#161A20" stroke-width="31"/>' +
  '<path d="M255 191H129V317H255V191Z" stroke="#161A20" stroke-width="10"/>' +
  '<path d="M236 210H148V298H236V210Z" fill="#161A20"/>' +
  '</svg>';

/**
 * The icon for the band, drawn 2 units lower: the desktop centres the Svg's box
 * on the row, and the mark sat high beside the text. The canvas grows by 4
 * units at the top (128 of 385 at 12 wide), so the box stays centred and the
 * mark moves down by half of that.
 */
export const BAND_ICON = {
  source: ICON_SVG.replace(
    'width="385" height="382" viewBox="0 0 385 382"',
    'width="12" height="16" viewBox="0 -128 385 510"',
  ),
  width: 12,
  height: 16,
};

import { getCookie } from './Cookie'

// Image visibility; Frame.tsx applies the images-shown and images-hidden classes before paint
export type ImagesMode = 'shown' | 'blurred' | 'hidden'

export const IMAGES_MODES: ImagesMode[] = ['shown', 'blurred', 'hidden']

/** The images cookie wins; before it is written, the old blur cookie decides (0 was clear, anything else blurred) */
export function imagesMode(images: string | null, blur: string | null): ImagesMode {
  const mode = IMAGES_MODES.find((value) => value === images)
  return mode ?? (blur === '0' ? 'shown' : 'blurred')
}

export function getImagesMode(): ImagesMode {
  return imagesMode(getCookie('images'), getCookie('blur'))
}

/** Pages render their covers and thumbnails with data-src, so a hidden page never requests them */
export function loadImage(img: HTMLImageElement): void {
  const src = img.dataset['src']
  if (src && !img.getAttribute('src')) img.src = src
}

/** Brings the open page in line with a mode picked in the dialog */
export function applyImages(mode: ImagesMode): void {
  const root = document.documentElement
  root.classList.toggle('images-shown', mode === 'shown')
  root.classList.toggle('images-hidden', mode === 'hidden')
  document.getElementById('cover-toggle')?.setAttribute('aria-pressed', String(mode === 'shown'))
  for (const img of Array.from(document.querySelectorAll<HTMLImageElement>('img[data-src]'))) {
    if (mode === 'hidden') img.removeAttribute('src')
    else loadImage(img)
  }
}

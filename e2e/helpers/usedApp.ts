import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'

/**
 * Puts every stylesheet of the served build on the page, as visiting each part of the app once does: a page's rules stay
 * after it is left, and each change is matched against all of them. A freshly opened page hides what that costs.
 */
export async function loadEveryStylesheet(page: Page, uiDir: string): Promise<void> {
  const names = readdirSync(join(uiDir, 'assets')).filter(name => name.endsWith('.css'))
  await page.evaluate(async names => {
    const links = [...document.querySelectorAll<HTMLLinkElement>('link[rel=stylesheet]')].map(link => link.href)
    const base = links.find(href => href.includes('/assets/'))!.replace(/[^/]+$/u, '')
    await Promise.all(
      names
        .filter(name => !links.includes(base + name))
        .map(
          name =>
            new Promise<void>((resolve, reject) => {
              const link = document.createElement('link')
              link.rel = 'stylesheet'
              link.href = base + name
              link.onload = () => resolve()
              link.onerror = () => reject(new Error(`Could not load ${name}`))
              document.head.append(link)
            }),
        ),
    )
  }, names)
}

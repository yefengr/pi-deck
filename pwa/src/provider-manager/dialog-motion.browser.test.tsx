import { afterEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { setLanguagePreference } from '@/lib/i18n/locale';
import { renderPwa } from '@/test/browser/render';
import { ProviderManager } from './index';

const snapshot = {
  revision: 'a'.repeat(64), groups: [], catalog: [], codexAccounts: [],
  providers: [{ id: crypto.randomUUID(), name: 'Demo API', provider: 'openai', baseUrl: 'https://example.invalid/v1', configured: true }],
};

function sampleFrame() {
  const backdrop = getComputedStyle(document.querySelector('.mantine-Drawer-overlay')!);
  const overlay = document.querySelector('.mantine-Modal-overlay');
  const style = overlay && getComputedStyle(overlay);
  const modal = document.querySelector('.mantine-Modal-content');
  const cancel = modal?.querySelector<HTMLButtonElement>('.pm-actions button[type=button]');
  return {
    background: backdrop.visibility === 'visible' ? Number(backdrop.opacity) : 0,
    scrim: Number(style?.opacity ?? 0),
    paintedFrom: style?.backgroundClip === 'content-box' ? parseFloat(style.paddingLeft) : 0,
    opacity: modal ? Number(getComputedStyle(modal).opacity) : 0,
    text: modal?.textContent,
    cancelPosition: [cancel?.offsetLeft, cancel?.offsetTop],
    inert: modal?.querySelector('form')?.inert,
  };
}

afterEach(() => {
  for (const side of ['top', 'right', 'left']) document.documentElement.style.removeProperty(`--pwa-safe-${side}`);
});

for (const width of [1280, 390]) {
  test(`删除供应商确认框进出时遮罩连续、退场内容和按钮位置不变 ${width}`, async () => {
    setLanguagePreference('en');
    await page.viewport(width, 900);
    document.documentElement.style.setProperty('--pwa-safe-top', '24px');
    document.documentElement.style.setProperty('--pwa-safe-right', '24px');
    document.documentElement.style.setProperty('--pwa-safe-left', '12px');
    const operations: string[] = [];
    let closed = 0;
    await renderPwa(<ProviderManager page="providers" computer="Demo" busy={false} close={() => { closed++; }} select={async () => {}}
      execute={async (op) => { operations.push(op.kind); return { snapshot }; }} />);
    const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
    // 等抽屉和详情转场各自落定，避免点击仍在移动的列表行。
    await expect.element(button(/^Demo API/)).toBeVisible();
    const drawer = document.querySelector('.pm-drawer')!;
    await expect.poll(() => drawer.getBoundingClientRect().right).toBeCloseTo(width, 0);
    await expect.poll(() => sampleFrame().background).toBe(1);
    const header = drawer.querySelector('header')!;
    expect(drawer.getBoundingClientRect().width).toBe(width === 1280 ? 480 + 24 : width);
    expect(header.getBoundingClientRect().height).toBe((width === 1280 ? 76 : 48) + 24);
    if (width === 390) {
      await expect.element(button('Close')).not.toBeInTheDocument();
      await expect.element(button('Back')).toBeVisible();
      expect(button('Back').element().querySelector('svg')?.getAttribute('width')).toBe('20');
      expect(button('Back').element().getBoundingClientRect().left).toBe(4 + 12);
    } else {
      await expect.element(button('Back')).not.toBeInTheDocument();
      await expect.element(button('Close')).toBeVisible();
      expect(drawer.querySelector('.mantine-Drawer-title')!.getBoundingClientRect().left - drawer.getBoundingClientRect().left).toBe(16);
    }
    await page.screenshot({ path: `../../.vitest/screenshots/provider-manager-${width}.png` });
    await button(/^Demo API/).click();
    await expect.poll(() => drawer.querySelector('.mantine-Drawer-title')?.textContent).toBe('Demo API');
    await expect.poll(() => drawer.querySelector('.pm-leaving > *')).toBeNull();
    const remove = button('Delete provider');
    await expect.element(remove).toBeVisible();
    const frames: ReturnType<typeof sampleFrame>[] = [];
    let id = 0;
    const sample = () => {
      frames.push(sampleFrame());
      id = requestAnimationFrame(sample);
    };
    sample();
    try {
      await remove.click();
      await expect.poll(() => sampleFrame().opacity).toBe(1);
      await expect.poll(() => sampleFrame().scrim).toBe(1);
      const full = sampleFrame();
      expect(full.text).toContain('Also delete local credentials');
      expect(full.text).toContain('Confirm');
      const opening = frames.splice(0);
      await button('Cancel').click();
      await expect.poll(() => document.querySelector('.mantine-Modal-overlay, .mantine-Modal-content')).toBeNull();
      await expect.element(remove).toHaveFocus();
      for (const phase of [opening, frames]) {
        expect(phase.some((frame) => frame.scrim > 0 && frame.scrim < 1)).toBe(true);
        expect(phase.some((frame) => frame.opacity > 0 && frame.opacity < 1)).toBe(true);
        if (width === 1280) expect(phase.every((frame) => frame.background === 1)).toBe(true);
        for (const frame of phase.filter((frame) => frame.scrim > 0)) {
          expect(frame.paintedFrom).toBeCloseTo(drawer.getBoundingClientRect().left, 0);
        }
      }
      for (const frame of frames.filter((frame) => frame.opacity > 0 && frame.opacity < 1)) {
        expect(frame.text).toBe(full.text);
        expect(frame.cancelPosition).toEqual(full.cancelPosition);
        expect(frame.inert).toBe(true);
      }
      expect(operations).toEqual(['read']);
      expect(sampleFrame().background).toBe(1);
      cancelAnimationFrame(id);
      await button('Back').click();
      await expect.poll(() => drawer.querySelector('.mantine-Drawer-title')?.textContent).toBe('Provider management');
      await expect.poll(() => drawer.querySelector('.pm-leaving > *')).toBeNull();
      await button(width === 390 ? 'Back' : 'Close').click();
      await expect.poll(() => closed).toBe(1);
    } finally {
      cancelAnimationFrame(id);
    }
  });
}

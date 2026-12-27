/**
 * 终端工作台左右两栏的拖动调宽。宽度写在 #app-shell 的 CSS 变量上，
 * 由网格列直接引用；手机抽屉模式下分隔条被样式隐藏，这里无需区分。
 */

type PaneSide = 'host' | 'agent';

interface PaneLimits {
  min: number;
  max: number;
  fallback: number;
  variable: string;
  storageKey: string;
  openClass: string;
}

const PANES: Record<PaneSide, PaneLimits> = {
  host: { min: 200, max: 480, fallback: 240, variable: '--host-pane-width', storageKey: 'edgessh.layout.host-width', openClass: 'host-sidebar-open' },
  agent: { min: 260, max: 600, fallback: 340, variable: '--agent-pane-width', storageKey: 'edgessh.layout.agent-width', openClass: 'agent-sidebar-open' },
};
/** 两栏再宽也要给终端留出可用的列数。 */
const MIN_TERMINAL_WIDTH = 360;
const KEYBOARD_STEP = 16;

function readWidth(shell: HTMLElement, pane: PaneLimits): number {
  return parseFloat(shell.style.getPropertyValue(pane.variable)) || pane.fallback;
}

export function setupPaneResizers(shell: HTMLElement, onResize: () => void): void {
  for (const side of Object.keys(PANES) as PaneSide[]) {
    const pane = PANES[side];
    const other = PANES[side === 'host' ? 'agent' : 'host'];
    const handle = shell.querySelector<HTMLElement>(`[data-pane-resizer="${side}"]`);
    if (!handle) continue;

    const clamp = (width: number): number => {
      const otherWidth = shell.classList.contains(other.openClass) ? readWidth(shell, other) : 0;
      const room = shell.clientWidth - otherWidth - MIN_TERMINAL_WIDTH;
      return Math.round(Math.max(pane.min, Math.min(pane.max, room, width)));
    };
    const apply = (width: number): number => {
      const value = clamp(width);
      shell.style.setProperty(pane.variable, `${value}px`);
      handle.setAttribute('aria-valuenow', String(value));
      return value;
    };
    const save = (): void => {
      try { localStorage.setItem(pane.storageKey, String(readWidth(shell, pane))); } catch { /* Storage can be disabled. */ }
    };

    let stored = Number.NaN;
    try { stored = Number(localStorage.getItem(pane.storageKey)); } catch { /* Storage can be disabled. */ }
    const initial = Number.isFinite(stored) && stored > 0 ? Math.max(pane.min, Math.min(pane.max, stored)) : pane.fallback;
    shell.style.setProperty(pane.variable, `${initial}px`);
    handle.setAttribute('aria-valuemin', String(pane.min));
    handle.setAttribute('aria-valuemax', String(pane.max));
    handle.setAttribute('aria-valuenow', String(initial));

    let startX = 0;
    let startWidth = 0;
    let frame = 0;
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      startX = event.clientX;
      startWidth = readWidth(shell, pane);
      handle.classList.add('active');
      document.body.classList.add('pane-resizing');
    });
    handle.addEventListener('pointermove', (event) => {
      if (!handle.hasPointerCapture(event.pointerId)) return;
      const delta = event.clientX - startX;
      apply(side === 'host' ? startWidth + delta : startWidth - delta);
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; onResize(); });
    });
    handle.addEventListener('lostpointercapture', () => {
      handle.classList.remove('active');
      document.body.classList.remove('pane-resizing');
      save();
      onResize();
    });
    handle.addEventListener('dblclick', () => {
      apply(pane.fallback);
      save();
      onResize();
    });
    handle.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const grow = (event.key === 'ArrowRight') === (side === 'host');
      apply(readWidth(shell, pane) + (grow ? KEYBOARD_STEP : -KEYBOARD_STEP));
      save();
      onResize();
    });
  }
}

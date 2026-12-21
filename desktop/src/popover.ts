import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BrowserWindow, screen, type Tray } from 'electron';
import { computePopoverPosition } from './popover-position.js';
import { popoverWebPreferences } from './web-preferences.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** The popover is the only file:// page the app loads; the navigation and IPC
 *  guards pin to this exact URL rather than allowing any local file. */
export const POPOVER_FILE_PATH = path.join(
  __dirname,
  '../renderer/popover.html',
);
export const POPOVER_FILE_URL = pathToFileURL(POPOVER_FILE_PATH).href;

const WIDTH = 316;
// +40 for the second action row (OpenAI / Claude base URLs, #1956).
const HEIGHT = 388;

let popover: BrowserWindow | null = null;

// A Control-Center-style glass panel anchored under the tray icon.
// Real macOS material: frameless window with SYSTEM rounded corners +
// NSVisualEffectView vibrancy + native shadow. No `transparent: true` —
// that path composites the window itself and defeats the vibrancy blur;
// instead the page background stays transparent and the material shows
// through. Created once, then shown/hidden; hides on blur like a menu.
export function createPopover(): BrowserWindow {
  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    show: false,
    frame: false,
    roundedCorners: true, // native macOS corner mask + matching shadow
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    ...(process.platform === 'darwin'
      ? {
          // 'popover' follows the app appearance, which main.ts pins via
          // nativeTheme.themeSource to the DASHBOARD's theme choice — so the
          // glass flips dark/light together with the dashboard. The dark
          // variant is deepened toward black by the panel's CSS tint.
          vibrancy: 'popover' as const,
          visualEffectState: 'active' as const,
          backgroundColor: '#00000000',
        }
      : {
          // Windows 11 acrylic; older Windows falls back to the solid CSS bg.
          backgroundMaterial: 'acrylic' as const,
        }),
    webPreferences: popoverWebPreferences(
      path.join(__dirname, 'preload-popover.cjs'),
    ),
  });

  // Follow the user across Spaces. `visibleOnFullScreen` is what lets the
  // popover appear over another app's fullscreen Space, but Electron delivers
  // it by transforming the process into a UI-element app — its own source says
  // it "functionally mimics app.dock.hide()" — which silently removed the Dock
  // icon the first time the popover opened. `skipTransformProcessType` keeps
  // the collection behaviour and leaves the Dock icon to main.ts' showInDock.
  // The cost: with the icon shown, macOS will not float the popover over
  // someone else's fullscreen Space (a rule since 10.14). Users who turn the
  // Dock icon off get that back, exactly as before.
  win.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });

  void win
    .loadFile(POPOVER_FILE_PATH)
    .then(() => {
      if (win.isDestroyed()) return;
      if (process.platform !== 'darwin') {
        return win.webContents.executeJavaScript(
          "document.body.classList.add('no-vibrancy')",
        );
      }
    })
    .catch(() => {
      // The window can be closed or recreated while the file loads (or while the
      // no-vibrancy script runs). A destroyed window needs silence, not a fatal
      // unhandled rejection from the process safety net (#192).
    });

  win.on('blur', () => win.hide());
  win.on('closed', () => {
    popover = null;
  });
  return win;
}

export function getPopoverWindow(): BrowserWindow | null {
  return popover;
}

export function togglePopover(tray: Tray): void {
  if (!popover || popover.isDestroyed()) popover = createPopover();

  if (popover.isVisible()) {
    popover.hide();
    return;
  }

  const b = tray.getBounds();
  const hasTrayBounds = b.width > 0 || b.height > 0;
  // Match the display holding the tray icon (or cursor when bounds are empty)
  // so multi-monitor setups and top/side taskbars stay inside workArea (#2210).
  const cursor = screen.getCursorScreenPoint();
  const display = hasTrayBounds
    ? screen.getDisplayMatching(b)
    : screen.getDisplayNearestPoint(cursor);
  const { x, y } = computePopoverPosition(
    b,
    display.workArea,
    { width: WIDTH, height: HEIGHT },
    process.platform,
    cursor,
  );
  popover.setPosition(x, y, false);
  popover.webContents.send('librepool:refresh');
  popover.show();
  popover.focus();
}

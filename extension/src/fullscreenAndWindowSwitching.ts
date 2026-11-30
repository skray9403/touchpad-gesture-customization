import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {WindowSwitcherPopup} from 'resource:///org/gnome/shell/ui/altTab.js';
import {AltTabConstants, ExtSettings} from '../constants.js';
import {TouchpadSwipeGesture} from './swipeTracker.js';
import {easeActor} from './utils/environment.js';

const SWIPE_UP_TRIGGER_DELTA = 45;
const STACK_HORIZONTAL_THRESHOLD = 45;
const PREVIEW_ANIMATION_TIME = 150;

enum VerticalMode {
    NONE = 0,
    FULLSCREEN_OR_STACK = 1,
    WINDOW_SWITCHER = 2,
}

enum StackTarget {
    NONE = 0,
    FULLSCREEN = 1,
    STACK_LEFT = 2,
    STACK_RIGHT = 3,
}

let dummyWinCount = AltTabConstants.DUMMY_WIN_COUNT;

/**
 * Maps normalized swipe progress [0, 1] to a window switcher index.
 * @param progress normalized progress in [0, 1]
 * @param nelement number of items in the switcher
 */
function getIndexForProgress(progress: number, nelement: number): number {
    let index = Math.floor(progress * (nelement + 2 * dummyWinCount));
    index = index - dummyWinCount;
    return Math.clamp(index, 0, nelement - 1);
}

/**
 * Returns the average progress for a given window switcher index.
 * @param index selected item index
 * @param nelement number of items in the switcher
 */
function getAvgProgressForIndex(index: number, nelement: number): number {
    index = index + dummyWinCount;
    return (index + 0.5) / (nelement + 2 * dummyWinCount);
}

const ActionPreview = GObject.registerClass(
    class ActionPreview extends St.Widget {
        constructor() {
            super({
                reactive: false,
                style_class: 'tile-preview',
                visible: false,
            });

            this.add_style_class_name('gie-tile-window-preview');
        }

        showBox(box: Mtk.Rectangle) {
            this.set_position(box.x, box.y);
            this.set_size(box.width, box.height);

            if (!this.visible) {
                this.opacity = 0;
                this.visible = true;
                easeActor(this as St.Widget, {
                    opacity: 255,
                    duration: PREVIEW_ANIMATION_TIME,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
        }

        hidePreview() {
            if (!this.visible) return;

            easeActor(this as St.Widget, {
                opacity: 0,
                duration: PREVIEW_ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onStopped: () => {
                    this.visible = false;
                },
            });
        }
    }
);

/**
 * Combined vertical swipe gesture:
 * - Swipe UP: Fullscreen the focused window (or un-fullscreen if already
 *   fullscreen). When `stack-windows-on-fullscreen-swipe` is enabled, sliding
 *   horizontally after swiping up stacks the focused window and the previous
 *   MRU window side-by-side on the active monitor using native Mutter APIs.
 * - Swipe DOWN: Open GNOME Shell's native WindowSwitcherPopup to switch windows.
 */
export class FullscreenAndWindowSwitchingExtension implements ISubExtension {
    private _swipeGesture?: typeof TouchpadSwipeGesture.prototype;
    private _connectHandlers: number[] = [];
    private _preview: typeof ActionPreview.prototype;
    private _uiGroupAddedActorId = 0;
    private _mode = VerticalMode.NONE;
    private _stackTarget = StackTarget.NONE;
    private _verticalDelta = 0;
    private _horizontalDelta = 0;
    private _switchedToHorizontal = false;
    private _focusWindow: Meta.Window | null = null;
    private _switcher?: typeof WindowSwitcherPopup.prototype;
    private _adjustment: St.Adjustment;
    private _progress = 0;
    private _altTabTimeoutId = 0;
    private _switcherActive = false;
    private _unredirectInhibited = false;

    constructor(nfingers: number[]) {
        this._adjustment = new St.Adjustment({
            value: 0,
            lower: 0,
            upper: 1,
        });

        this._preview = new ActionPreview();
        Main.layoutManager.uiGroup.add_child(this._preview);
        this._uiGroupAddedActorId = Main.layoutManager.uiGroup.connect(
            'child-added',
            () => {
                Main.layoutManager.uiGroup.set_child_above_sibling(
                    this._preview,
                    null
                );
            }
        );
        Main.layoutManager.uiGroup.set_child_above_sibling(this._preview, null);

        this._swipeGesture = new TouchpadSwipeGesture(
            nfingers,
            Shell.ActionMode.NORMAL,
            Clutter.Orientation.VERTICAL,
            false,
            this._checkAllowedGesture.bind(this)
        );
    }

    apply(): void {
        this._adjustment.connect(
            'notify::value',
            this._onUpdateAdjustmentValue.bind(this)
        );

        const windowSwitcherSettings = new Gio.Settings({
            schema_id: 'org.gnome.shell.window-switcher',
        });

        windowSwitcherSettings.set_boolean(
            'current-workspace-only',
            !ExtSettings.ALTTAB_ALL_WORKSPACES
        );

        if (!this._swipeGesture) return;

        this._connectHandlers = [
            this._swipeGesture.connect('begin', this._gestureBegin.bind(this)),
            this._swipeGesture.connect(
                'update',
                this._gestureUpdate.bind(this)
            ),
            this._swipeGesture.connect('end', this._gestureEnd.bind(this)),
        ];
    }

    destroy(): void {
        this._connectHandlers.forEach(handle =>
            this._swipeGesture?.disconnect(handle)
        );
        this._connectHandlers = [];
        this._swipeGesture?.destroy();
        this._swipeGesture = undefined;

        if (this._uiGroupAddedActorId) {
            Main.layoutManager.uiGroup.disconnect(this._uiGroupAddedActorId);
            this._uiGroupAddedActorId = 0;
        }

        Main.layoutManager.uiGroup.remove_child(this._preview);
        this._preview.destroy();

        this._cleanupSwitcher();
        this._uninhibitUnredirect();
    }

    private _checkAllowedGesture(): boolean {
        return (
            this._mode === VerticalMode.NONE &&
            Main.actionMode === Shell.ActionMode.NORMAL
        );
    }

    private _gestureBegin(): void {
        this._mode = VerticalMode.NONE;
        this._stackTarget = StackTarget.NONE;
        this._verticalDelta = 0;
        this._horizontalDelta = 0;
        this._switchedToHorizontal = false;
        this._focusWindow =
            (global.display.get_focus_window() as Meta.Window | null) ?? null;
    }

    private _gestureUpdate(
        _gesture: never,
        _time: never,
        delta: number,
        distance: number
    ): void {
        if (this._mode === VerticalMode.NONE) {
            if (delta === 0) return;

            if (delta < 0) {
                this._mode = VerticalMode.FULLSCREEN_OR_STACK;
            } else {
                this._mode = VerticalMode.WINDOW_SWITCHER;
                this._openWindowSwitcher();
                return;
            }
        }

        if (this._mode === VerticalMode.WINDOW_SWITCHER) {
            if (this._switcherActive) {
                this._progress = Math.clamp(
                    this._progress + delta / distance,
                    0,
                    1
                );
                this._adjustment.value = this._progress;
            }

            return;
        }

        // VerticalMode.FULLSCREEN_OR_STACK
        if (!this._focusWindow) return;

        const monitor = this._focusWindow.get_monitor();
        const monitorArea = global.display.get_monitor_geometry(monitor);
        const workArea = Main.layoutManager.getWorkAreaForMonitor(monitor);

        if (!this._switchedToHorizontal) {
            this._verticalDelta += delta;

            if (this._verticalDelta <= -SWIPE_UP_TRIGGER_DELTA) {
                this._stackTarget = StackTarget.FULLSCREEN;
                this._preview.showBox(
                    this._focusWindow.is_fullscreen() ? workArea : monitorArea
                );

                // If stacking option is enabled, allow sliding horizontally
                // after the upward swipe to stack windows side-by-side.
                if (
                    ExtSettings.STACK_WINDOWS_ON_FULLSCREEN_SWIPE &&
                    !this._focusWindow.is_fullscreen()
                ) {
                    this._switchedToHorizontal = true;
                    this._horizontalDelta = 0;
                    this._swipeGesture?.switchDirectionTo(
                        Clutter.Orientation.HORIZONTAL
                    );
                }
            }
        } else {
            this._horizontalDelta += delta;

            if (this._horizontalDelta <= -STACK_HORIZONTAL_THRESHOLD) {
                this._stackTarget = StackTarget.STACK_LEFT;
                const leftBox = workArea.copy();
                leftBox.width = Math.floor(leftBox.width / 2);
                this._preview.showBox(leftBox);
            } else if (this._horizontalDelta >= STACK_HORIZONTAL_THRESHOLD) {
                this._stackTarget = StackTarget.STACK_RIGHT;
                const rightBox = workArea.copy();
                const half = Math.floor(rightBox.width / 2);
                rightBox.x += half;
                rightBox.width = rightBox.width - half;
                this._preview.showBox(rightBox);
            } else {
                this._stackTarget = StackTarget.FULLSCREEN;
                this._preview.showBox(monitorArea);
            }
        }
    }

    private _gestureEnd(): void {
        if (this._mode === VerticalMode.WINDOW_SWITCHER) {
            this._finishWindowSwitcher();
        } else if (
            this._mode === VerticalMode.FULLSCREEN_OR_STACK &&
            this._focusWindow
        ) {
            this._preview.hidePreview();
            this._applyFullscreenOrStack(this._focusWindow, this._stackTarget);
        }

        this._mode = VerticalMode.NONE;
        this._stackTarget = StackTarget.NONE;
        this._verticalDelta = 0;
        this._horizontalDelta = 0;
        this._switchedToHorizontal = false;
        this._focusWindow = null;
    }

    private _applyFullscreenOrStack(window: Meta.Window, target: StackTarget) {
        if (target === StackTarget.NONE) return;

        if (target === StackTarget.FULLSCREEN) {
            if (window.is_fullscreen()) {
                window.unmake_fullscreen();
            } else {
                window.make_fullscreen();
            }

            return;
        }

        // Stack focused window + previous MRU normal window side-by-side
        const monitor = window.get_monitor();
        const workArea = Main.layoutManager.getWorkAreaForMonitor(monitor);
        const halfWidth = Math.floor(workArea.width / 2);
        const rightWidth = workArea.width - halfWidth;

        const leftRect = {
            x: workArea.x,
            y: workArea.y,
            width: halfWidth,
            height: workArea.height,
        };
        const rightRect = {
            x: workArea.x + halfWidth,
            y: workArea.y,
            width: rightWidth,
            height: workArea.height,
        };

        const primaryRect =
            target === StackTarget.STACK_LEFT ? leftRect : rightRect;
        const secondaryRect =
            target === StackTarget.STACK_LEFT ? rightRect : leftRect;

        this._placeWindowInRect(window, primaryRect);

        const companion = this._findCompanionWindow(window);

        if (companion) {
            this._placeWindowInRect(companion, secondaryRect);
            window.raise();
        }
    }

    private _placeWindowInRect(
        window: Meta.Window,
        rect: {x: number; y: number; width: number; height: number}
    ) {
        if (window.is_fullscreen()) window.unmake_fullscreen();
        if (window.is_maximized()) window.unmaximize();
        if (window.minimized) window.unminimize();

        window.move_resize_frame(true, rect.x, rect.y, rect.width, rect.height);
    }

    private _findCompanionWindow(primary: Meta.Window): Meta.Window | null {
        const workspace =
            primary.get_workspace() ??
            global.workspace_manager.get_active_workspace();
        const windows = global.display.get_tab_list(
            Meta.TabList.NORMAL,
            workspace
        );

        for (const candidate of windows) {
            if (
                candidate !== primary &&
                !candidate.minimized &&
                !candidate.is_skip_taskbar() &&
                candidate.get_window_type() === Meta.WindowType.NORMAL &&
                candidate.get_monitor() === primary.get_monitor() &&
                candidate.allows_move()
            ) {
                return candidate;
            }
        }

        return null;
    }

    private _openWindowSwitcher() {
        this._progress = 0;
        this._switcherActive = false;

        this._switcher = new WindowSwitcherPopup();
        this._switcher._switcherList.add_style_class_name(
            'gie-alttab-quick-transition'
        );
        this._switcher.connect('destroy', () => {
            this._switcher = undefined;
            this._switcherActive = false;
            this._uninhibitUnredirect();
        });

        this._switcher._resetNoModsTimeout = function () {
            if (this._noModsTimeoutId) {
                GLib.source_remove(this._noModsTimeoutId);
                this._noModsTimeoutId = 0;
            }
        };

        const nelement = this._switcher._items.length;

        if (nelement === 0) {
            this._switcher.destroy();
            this._switcher = undefined;
            return;
        }

        this._switcher.show(false, 'switch-windows', 0);
        this._switcher._popModal();
        this._inhibitUnredirect();

        if (this._switcher._initialDelayTimeoutId) {
            GLib.source_remove(this._switcher._initialDelayTimeoutId);
            this._switcher._initialDelayTimeoutId = 0;
        }

        const leftOver = AltTabConstants.MIN_WIN_COUNT - nelement;
        dummyWinCount =
            leftOver > 0
                ? Math.max(
                      AltTabConstants.DUMMY_WIN_COUNT,
                      Math.ceil(leftOver / 2)
                  )
                : AltTabConstants.DUMMY_WIN_COUNT;

        if (nelement === 1) {
            this._switcher._select(0);
            this._progress = 0;
        } else {
            this._progress = getAvgProgressForIndex(1, nelement);
            this._switcher._select(1);
        }

        this._adjustment.value = 0;

        if (this._altTabTimeoutId) GLib.source_remove(this._altTabTimeoutId);

        this._altTabTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            AltTabConstants.DELAY_DURATION,
            () => {
                Main.osdWindowManager.hideAll();
                if (this._switcher) this._switcher.opacity = 255;
                this._adjustment.value = this._progress;
                this._switcherActive = true;
                this._altTabTimeoutId = 0;
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    private _onUpdateAdjustmentValue() {
        if (!this._switcherActive || !this._switcher) return;

        const nelement = this._switcher._items.length;

        if (nelement > 1) {
            const index = getIndexForProgress(this._adjustment.value, nelement);
            this._switcher._select(index);
            const adjustment =
                this._switcher._switcherList._scrollView.hscroll?.adjustment;
            const transition = adjustment?.get_transition('value');

            if (transition) {
                transition.advance(AltTabConstants.POPUP_SCROLL_TIME);
            }
        }
    }

    private _finishWindowSwitcher() {
        if (this._switcher) {
            const win =
                this._switcher._items[this._switcher._selectedIndex]?.window;

            if (win) {
                if (typeof win.activate === 'function') {
                    win.activate(global.get_current_time());
                } else {
                    Main.activateWindow(win);
                }
            }
        }

        this._cleanupSwitcher();
    }

    private _cleanupSwitcher() {
        if (this._altTabTimeoutId) {
            GLib.source_remove(this._altTabTimeoutId);
            this._altTabTimeoutId = 0;
        }

        if (this._switcher) {
            this._switcher.destroy();
            this._switcher = undefined;
        }

        this._switcherActive = false;
        this._progress = 0;
        this._adjustment.value = 0;
        this._uninhibitUnredirect();
    }

    private _inhibitUnredirect() {
        if (this._unredirectInhibited) return;

        global.compositor.disable_unredirect();
        this._unredirectInhibited = true;
    }

    private _uninhibitUnredirect() {
        if (!this._unredirectInhibited) return;

        global.compositor.enable_unredirect();
        this._unredirectInhibited = false;
    }
}

import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {SwipeTracker} from 'resource:///org/gnome/shell/ui/swipeTracker.js';
import {HorizontalSwipeGestureType} from '../common/settings.js';
import {ArrowIconAnimation} from './animations/arrow.js';
import {createSwipeTracker} from './swipeTracker.js';
import {getVirtualKeyboard, IVirtualKeyboard} from './utils/keyboard.js';

enum AnimationState {
    WAITING = 0,
    DEFAULT = WAITING,
    LEFT = -1,
    RIGHT = 1,
}

const SNAP_POINT_THRESHOLD = 0.1;

/**
 * Built-in horizontal swipe actions that work universally across apps without
 * requiring per-app keybinding mappings:
 * - `UNIVERSAL_BACK_FORWARD`: Swipe left-to-right -> Back, right-to-left -> Forward
 * - `TAB_SWITCHING`: Swipe left-to-right -> Ctrl+Tab, right-to-left -> Ctrl+Shift+Tab
 */
export class HorizontalActionSwipeExtension implements ISubExtension {
    private _action:
        | HorizontalSwipeGestureType.UNIVERSAL_BACK_FORWARD
        | HorizontalSwipeGestureType.TAB_SWITCHING;
    private _connectHandlers: number[];
    private _swipeTracker: SwipeTracker;
    private _keyboard: IVirtualKeyboard;
    private _arrowIconAnimation: typeof ArrowIconAnimation.prototype;
    private _animationState = AnimationState.WAITING;
    private _focusWindow?: Meta.Window | null;

    constructor(
        nfingers: number[],
        action:
            | HorizontalSwipeGestureType.UNIVERSAL_BACK_FORWARD
            | HorizontalSwipeGestureType.TAB_SWITCHING,
        extensionPath: string
    ) {
        this._action = action;
        this._keyboard = getVirtualKeyboard();

        this._swipeTracker = createSwipeTracker(
            global.stage,
            nfingers,
            Shell.ActionMode.NORMAL,
            Clutter.Orientation.HORIZONTAL,
            false,
            1,
            {allowTouch: false}
        );

        this._connectHandlers = [
            this._swipeTracker.connect('begin', this._gestureBegin.bind(this)),
            this._swipeTracker.connect(
                'update',
                this._gestureUpdate.bind(this)
            ),
            this._swipeTracker.connect('end', this._gestureEnd.bind(this)),
        ];

        this._arrowIconAnimation = new ArrowIconAnimation(extensionPath);
        this._arrowIconAnimation.hide();
        Main.layoutManager.uiGroup.add_child(this._arrowIconAnimation);
    }

    destroy(): void {
        this._connectHandlers.forEach(handle =>
            this._swipeTracker.disconnect(handle)
        );
        this._connectHandlers = [];
        this._swipeTracker.destroy();
        this._arrowIconAnimation.destroy();
    }

    private _gestureBegin(tracker: SwipeTracker): void {
        this._focusWindow =
            global.display.get_focus_window() as Meta.Window | null;
        if (!this._focusWindow) return;

        this._animationState = AnimationState.WAITING;
        tracker.confirmSwipe(
            global.screen_width,
            [AnimationState.LEFT, AnimationState.DEFAULT, AnimationState.RIGHT],
            AnimationState.DEFAULT,
            AnimationState.DEFAULT
        );
    }

    private _gestureUpdate(_tracker: SwipeTracker, progress: number): void {
        switch (this._animationState) {
            case AnimationState.WAITING:
                if (
                    Math.abs(progress - AnimationState.DEFAULT) <
                    SNAP_POINT_THRESHOLD
                )
                    return;
                this._showArrow(progress);
                break;
            case AnimationState.RIGHT:
                progress =
                    (progress - SNAP_POINT_THRESHOLD) /
                    (AnimationState.RIGHT - SNAP_POINT_THRESHOLD);
                this._arrowIconAnimation.gestureUpdate(
                    Math.clamp(progress, 0, 1)
                );
                break;
            case AnimationState.LEFT:
                progress =
                    (progress + SNAP_POINT_THRESHOLD) /
                    (AnimationState.LEFT + SNAP_POINT_THRESHOLD);
                this._arrowIconAnimation.gestureUpdate(
                    Math.clamp(progress, 0, 1)
                );
                break;
        }
    }

    private _gestureEnd(
        _tracker: SwipeTracker,
        duration: number,
        progress: AnimationState
    ): void {
        if (this._animationState === AnimationState.WAITING) {
            if (progress === AnimationState.DEFAULT) return;
            this._showArrow(progress);
        }

        switch (this._animationState) {
            case AnimationState.RIGHT: {
                const normalized = Math.clamp(
                    (progress - SNAP_POINT_THRESHOLD) /
                        (AnimationState.RIGHT - SNAP_POINT_THRESHOLD),
                    0,
                    1
                );
                this._arrowIconAnimation.gestureEnd(
                    duration,
                    normalized,
                    () => {
                        if (normalized !== 0) {
                            this._triggerAction(true);
                        }
                    }
                );
                break;
            }

            case AnimationState.LEFT: {
                const normalized = Math.clamp(
                    (progress + SNAP_POINT_THRESHOLD) /
                        (AnimationState.LEFT + SNAP_POINT_THRESHOLD),
                    0,
                    1
                );
                this._arrowIconAnimation.gestureEnd(
                    duration,
                    normalized,
                    () => {
                        if (normalized !== 0) {
                            this._triggerAction(false);
                        }
                    }
                );
                break;
            }
        }
    }

    private _triggerAction(leftToRight: boolean) {
        if (this._action === HorizontalSwipeGestureType.TAB_SWITCHING) {
            if (leftToRight) {
                this._keyboard.sendKeys([
                    Clutter.KEY_Control_L,
                    Clutter.KEY_Tab,
                ]);
            } else {
                this._keyboard.sendKeys([
                    Clutter.KEY_Control_L,
                    Clutter.KEY_Shift_L,
                    Clutter.KEY_Tab,
                ]);
            }

            return;
        }

        // UNIVERSAL_BACK_FORWARD
        this._keyboard.sendKeys([
            leftToRight ? Clutter.KEY_Back : Clutter.KEY_Forward,
        ]);
    }

    private _showArrow(progress: number) {
        const [height, width] = [
            this._arrowIconAnimation.height,
            this._arrowIconAnimation.width,
        ];
        const workArea = this._getWorkArea();
        const goingRight = progress > AnimationState.DEFAULT;

        this._animationState = goingRight
            ? AnimationState.RIGHT
            : AnimationState.LEFT;

        // For Back/Forward: swiping left-to-right shows the Back (left) arrow.
        // For Tab Switching: swiping left-to-right moves forward (right arrow).
        const showLeftArrow =
            this._action === HorizontalSwipeGestureType.UNIVERSAL_BACK_FORWARD
                ? goingRight
                : !goingRight;

        if (showLeftArrow) {
            this._arrowIconAnimation.gestureBegin(
                'arrow1-left-symbolic.svg',
                true
            );
            this._arrowIconAnimation.set_position(
                workArea.x + width,
                workArea.y + Math.round((workArea.height - height) / 2)
            );
        } else {
            this._arrowIconAnimation.gestureBegin(
                'arrow1-right-symbolic.svg',
                false
            );
            this._arrowIconAnimation.set_position(
                workArea.x + workArea.width - 2 * width,
                workArea.y + Math.round((workArea.height - height) / 2)
            );
        }
    }

    private _getWorkArea() {
        const window = this._focusWindow;
        if (window) return window.get_frame_rect();

        return Main.layoutManager.getWorkAreaForMonitor(
            Main.layoutManager.currentMonitor?.index ?? 0
        );
    }
}

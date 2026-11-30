import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {CustomEventType} from 'resource:///org/gnome/shell/ui/swipeTracker.js';
import {LongPressGestureType} from '../common/settings.js';
import {TouchpadConstants} from '../constants.js';

const MOVE_OPACITY = 220;
const MOVE_SPEED_MULTIPLIER = 1.6;

/**
 * Handles multi-finger long-press gestures (e.g. 3-finger long press to move
 * the focused window directly via native Mutter `Meta.Window.move_frame`).
 *
 * Registered before swipe trackers in `extension.ts` so that once a long press
 * arms window moving, subsequent `TOUCHPAD_SWIPE` events from the same fingers
 * are intercepted (`Clutter.EVENT_STOP`) to drag the window instead of firing
 * vertical/horizontal swipe actions.
 */
export class LongPressGestureExtension implements ISubExtension {
    private _actions: Map<number, LongPressGestureType>;
    private _stageCaptureEvent = 0;
    private _holdTimerId = 0;
    private _activeFingers = 0;
    private _moveArmed = false;
    private _moving = false;
    private _targetWindow: Meta.Window | null = null;
    private _windowActor: Meta.WindowActor | null = null;
    private _originalOpacity = 255;
    private _windowX = 0;
    private _windowY = 0;

    constructor(actions: Map<number, LongPressGestureType>) {
        this._actions = actions;
        this._stageCaptureEvent = global.stage.connect(
            'captured-event::touchpad',
            this._handleEvent.bind(this)
        );
    }

    destroy(): void {
        this._cancelMove();

        if (this._stageCaptureEvent) {
            global.stage.disconnect(this._stageCaptureEvent);
            this._stageCaptureEvent = 0;
        }
    }

    private _handleEvent(
        _actor: undefined | Clutter.Actor,
        event: CustomEventType
    ): boolean {
        const eventType = event.type();

        if (eventType === Clutter.EventType.TOUCHPAD_HOLD) {
            return this._handleHoldEvent(event);
        }

        if (eventType === Clutter.EventType.TOUCHPAD_SWIPE) {
            return this._handleSwipeEvent(event);
        }

        if (eventType === Clutter.EventType.TOUCHPAD_PINCH) {
            this._cancelMove();
        }

        return Clutter.EVENT_PROPAGATE;
    }

    private _handleHoldEvent(event: CustomEventType): boolean {
        const fingers = event.get_touchpad_gesture_finger_count();
        const phase = event.get_gesture_phase();

        switch (phase) {
            case Clutter.TouchpadGesturePhase.BEGIN: {
                this._clearHoldTimer();

                if (
                    Main.actionMode !== Shell.ActionMode.NORMAL ||
                    this._actions.get(fingers) !==
                        LongPressGestureType.MOVE_WINDOW
                ) {
                    this._activeFingers = 0;
                    return Clutter.EVENT_PROPAGATE;
                }

                this._activeFingers = fingers;
                this._moveArmed = false;
                this._moving = false;

                const delay = Math.max(
                    TouchpadConstants.LONG_PRESS_DELAY_DURATION,
                    310
                );
                this._holdTimerId = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT,
                    delay,
                    () => {
                        this._holdTimerId = 0;
                        this._armWindowMove();
                        return GLib.SOURCE_REMOVE;
                    }
                );
                break;
            }

            case Clutter.TouchpadGesturePhase.CANCEL:
                // When the user starts dragging after the long-press timer
                // fired, libinput emits HOLD CANCEL right before SWIPE BEGIN.
                // Keep `_moveArmed` intact so `_handleSwipeEvent` takes over.
                this._clearHoldTimer();

                if (!this._moveArmed && !this._moving) {
                    this._activeFingers = 0;
                }

                break;

            case Clutter.TouchpadGesturePhase.END:
                // Fingers lifted without dragging -> cleanly disarm
                this._cancelMove();
                break;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    private _handleSwipeEvent(event: CustomEventType): boolean {
        if (!this._moveArmed && !this._moving) {
            this._clearHoldTimer();
            return Clutter.EVENT_PROPAGATE;
        }

        const fingers = event.get_touchpad_gesture_finger_count();

        if (fingers !== this._activeFingers || !this._targetWindow) {
            this._cancelMove();
            return Clutter.EVENT_PROPAGATE;
        }

        const phase = event.get_gesture_phase();

        switch (phase) {
            case Clutter.TouchpadGesturePhase.BEGIN: {
                this._moving = true;

                if (this._targetWindow.is_fullscreen()) {
                    this._targetWindow.unmake_fullscreen();
                }

                if (this._targetWindow.is_maximized()) {
                    this._targetWindow.unmaximize();
                }

                const rect = this._targetWindow.get_frame_rect();
                this._windowX = rect.x;
                this._windowY = rect.y;
                return Clutter.EVENT_STOP;
            }

            case Clutter.TouchpadGesturePhase.UPDATE: {
                const [dx, dy] =
                    event.get_gesture_motion_delta_unaccelerated() as [
                        number,
                        number,
                    ];
                const scale =
                    TouchpadConstants.SWIPE_MULTIPLIER * MOVE_SPEED_MULTIPLIER;
                this._windowX += dx * scale;
                this._windowY += dy * scale;

                this._targetWindow.move_frame(
                    true,
                    Math.round(this._windowX),
                    Math.round(this._windowY)
                );
                return Clutter.EVENT_STOP;
            }

            case Clutter.TouchpadGesturePhase.END:
            case Clutter.TouchpadGesturePhase.CANCEL:
                this._cancelMove();
                return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_STOP;
    }

    private _armWindowMove() {
        if (Main.actionMode !== Shell.ActionMode.NORMAL) return;

        const window =
            (global.display.get_focus_window() as Meta.Window | null) ?? null;

        if (!window || !window.allows_move()) {
            this._activeFingers = 0;
            return;
        }

        this._targetWindow = window;
        this._moveArmed = true;

        const rect = window.get_frame_rect();
        this._windowX = rect.x;
        this._windowY = rect.y;

        const actor =
            window.get_compositor_private() as Meta.WindowActor | null;

        if (actor) {
            this._windowActor = actor;
            this._originalOpacity = actor.opacity;
            actor.opacity = MOVE_OPACITY;
        }
    }

    private _clearHoldTimer() {
        if (this._holdTimerId) {
            GLib.source_remove(this._holdTimerId);
            this._holdTimerId = 0;
        }
    }

    private _cancelMove() {
        this._clearHoldTimer();

        if (this._windowActor) {
            this._windowActor.opacity = this._originalOpacity;
            this._windowActor = null;
        }

        this._targetWindow = null;
        this._activeFingers = 0;
        this._moveArmed = false;
        this._moving = false;
    }
}

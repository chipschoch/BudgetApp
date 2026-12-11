import {
  Component,
  ElementRef,
  effect,
  input,
  output,
  signal,
  viewChild,
} from "@angular/core";

export interface SelectOption {
  value: string;
  label: string;
}

@Component({
  selector: "app-inline-edit",
  host: { "(click)": "start()" },
  template: `
    @if (editing()) {
      @if (type() === "select") {
        <select
          #box
          class="cell-input"
          (change)="commit(box.value)"
          (blur)="commit(box.value)"
          (keydown.escape)="cancel()"
        >
          @for (o of options(); track o.value) {
            <option [value]="o.value" [selected]="o.value === value()">
              {{ o.label }}
            </option>
          }
        </select>
      } @else {
        <input
          #box
          class="cell-input"
          [type]="type()"
          [attr.step]="type() === 'number' ? '0.01' : null"
          [value]="value()"
          (keydown.enter)="commit(box.value)"
          (keydown.escape)="cancel()"
          (blur)="commit(box.value)"
        />
      }
    } @else {
      <span
        class="display"
        [class.editable]="!disabled()"
        [attr.tabindex]="disabled() ? null : 0"
        (keydown.enter)="start()"
        >{{ display() ?? value() }}</span
      >
    }
  `,
  styles: `
    :host {
      display: block;
      min-height: 1.5em;
    }
    .display {
      display: block;
      min-height: 1.5em;
      padding: 2px 4px;
      border-radius: 3px;
    }
    .display.editable {
      cursor: text;
    }
    .display.editable:hover,
    .display.editable:focus-visible {
      background: color-mix(in srgb, currentColor 8%, transparent);
      outline: none;
    }
    .cell-input {
      width: 100%;
      box-sizing: border-box;
      font: inherit;
      color: var(--mat-sys-on-surface, inherit);
      text-align: inherit;
      padding: 2px 4px;
      border: 1px solid var(--mat-sys-primary, #1976d2);
      border-radius: 3px;
      outline: none;
      background: var(--mat-sys-surface, #fff);
    }
  `,
})
export class InlineEdit {
  /** Raw value shown in the editor. */
  readonly value = input("");
  /** Text shown when not editing (defaults to `value`). */
  readonly display = input<string | null>(null);
  readonly type = input<"text" | "date" | "number" | "select">("text");
  readonly options = input<SelectOption[]>([]);
  readonly disabled = input(false);

  /** Emits the new raw string, only when it changed. */
  readonly save = output<string>();

  protected readonly editing = signal(false);
  private readonly box =
    viewChild<ElementRef<HTMLInputElement | HTMLSelectElement>>("box");

  constructor() {
    effect(() => {
      const el = this.box()?.nativeElement;
      if (!el) return;
      el.focus();
      if (el instanceof HTMLSelectElement) {
        // Focusing a <select> doesn't open it; open the list so one click is enough.
        try {
          el.showPicker();
        } catch {
          // Unsupported browser or no user activation: leave it focused.
        }
      } else if (el.type !== "date") {
        el.select();
      }
    });
  }

  start(): void {
    if (this.disabled() || this.editing()) return;
    this.editing.set(true);
  }

  cancel(): void {
    this.editing.set(false);
  }

  commit(raw: string): void {
    // blur fires after Enter/Escape removes the editor, so ignore it
    if (!this.editing()) return;
    this.editing.set(false);
    if (raw !== this.value()) this.save.emit(raw);
  }
}
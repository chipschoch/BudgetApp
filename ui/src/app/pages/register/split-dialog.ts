import { Component, computed, inject, signal } from "@angular/core";
import { MatButtonModule } from "@angular/material/button";
import {
  MAT_DIALOG_DATA,
  MatDialogModule,
  MatDialogRef,
} from "@angular/material/dialog";
import { MatIconModule } from "@angular/material/icon";
import { formatCents, parseCents } from "../../core/money";

/** All cents are magnitudes (positive); the caller applies the sign. */
export interface SplitDialogData {
  originalCents: number;
  categories: { id: number; name: string }[];
  rows: { categoryId: number; cents: number; memo: string | null }[];
}

export interface SplitResult {
  categoryId: number;
  cents: number;
  memo: string | null;
}

interface Row {
  categoryId: number | null;
  amount: string;
  memo: string;
}

@Component({
  selector: "app-split-dialog",
  imports: [MatDialogModule, MatButtonModule, MatIconModule],
  template: `
    <h2 mat-dialog-title>Split across categories</h2>
    <mat-dialog-content>
      <div class="grid head">
        <span>Category</span><span>Amount</span><span>Memo</span><span></span>
      </div>

      @for (r of rows(); track $index; let i = $index) {
        <div class="grid">
          <select class="cell-input" (change)="setCategory(i, $event)">
            <option value="" disabled [selected]="r.categoryId === null">
              Choose…
            </option>
            @for (c of data.categories; track c.id) {
              <option [value]="c.id" [selected]="c.id === r.categoryId">
                {{ c.name }}
              </option>
            }
          </select>
          <input
            class="cell-input amt"
            type="number"
            step="0.01"
            min="0"
            [value]="r.amount"
            (input)="setAmount(i, $event)" />
          <input
            class="cell-input"
            type="text"
            [value]="r.memo"
            (input)="setMemo(i, $event)" />
          <button
            type="button"
            class="icon-btn"
            aria-label="Remove row"
            [disabled]="rows().length === 1"
            (click)="remove(i)">
            <mat-icon>close</mat-icon>
          </button>
        </div>
      }

      <button mat-button type="button" (click)="add()">
        <mat-icon>add</mat-icon> Add row
      </button>

      <div class="totals">
        <strong>Total {{ fmt(total()) }}</strong>
        <span class="was">Was {{ fmt(data.originalCents) }}</span>
      </div>
    </mat-dialog-content>

    <mat-dialog-actions align="end">
      <button mat-button type="button" mat-dialog-close>Cancel</button>
      <button
        mat-flat-button
        type="button"
        [disabled]="!valid()"
        (click)="save()">
        Save
      </button>
    </mat-dialog-actions>
  `,
  styles: `
    .grid {
      display: grid;
      grid-template-columns: 1fr 110px 1fr 32px;
      gap: 8px;
      align-items: center;
      margin-bottom: 8px;
    }
    .head {
      font-size: 0.8em;
      opacity: 0.7;
    }
    .cell-input {
      width: 100%;
      box-sizing: border-box;
      font: inherit;
      color: var(--mat-sys-on-surface, inherit);
      padding: 4px 6px;
      border: 1px solid var(--mat-sys-outline, #888);
      border-radius: 3px;
      background: var(--mat-sys-surface, #fff);
    }
    .amt {
      text-align: right;
    }
    .icon-btn {
      border: 0;
      background: none;
      cursor: pointer;
      color: inherit;
      opacity: 0.6;
    }
    .icon-btn:hover:not(:disabled) {
      opacity: 1;
    }
    .icon-btn:disabled {
      opacity: 0.2;
      cursor: default;
    }
    .totals {
      display: flex;
      justify-content: space-between;
      margin-top: 12px;
    }
    .was {
      opacity: 0.7;
    }
  `,
})
export class SplitDialog {
  protected readonly data = inject<SplitDialogData>(MAT_DIALOG_DATA);
  private readonly ref =
    inject<MatDialogRef<SplitDialog, SplitResult[]>>(MatDialogRef);
  protected readonly fmt = formatCents;

  protected readonly rows = signal<Row[]>(
    this.data.rows.map((r) => ({
      categoryId: r.categoryId,
      amount: (r.cents / 100).toFixed(2),
      memo: r.memo ?? "",
    })),
  );

  protected readonly total = computed(() =>
    this.rows().reduce((sum, r) => sum + (parseCents(r.amount) ?? 0), 0),
  );

  protected readonly valid = computed(
    () =>
      this.rows().length > 0 &&
      this.rows().every(
        (r) => r.categoryId !== null && (parseCents(r.amount) ?? 0) > 0,
      ),
  );

  private patch(i: number, change: Partial<Row>): void {
    this.rows.update((rs) =>
      rs.map((r, idx) => (idx === i ? { ...r, ...change } : r)),
    );
  }

  setCategory(i: number, ev: Event): void {
    const v = (ev.target as HTMLSelectElement).value;
    this.patch(i, { categoryId: v ? Number(v) : null });
  }

  setAmount(i: number, ev: Event): void {
    this.patch(i, { amount: (ev.target as HTMLInputElement).value });
  }

  setMemo(i: number, ev: Event): void {
    this.patch(i, { memo: (ev.target as HTMLInputElement).value });
  }

  add(): void {
    // Pre-fill with whatever is left of the original total.
    const left = this.data.originalCents - this.total();
    this.rows.update((rs) => [
      ...rs,
      {
        categoryId: null,
        amount: left > 0 ? (left / 100).toFixed(2) : "",
        memo: "",
      },
    ]);
  }

  remove(i: number): void {
    this.rows.update((rs) => rs.filter((_, idx) => idx !== i));
  }

  save(): void {
    this.ref.close(
      this.rows().map((r) => ({
        categoryId: r.categoryId!,
        cents: parseCents(r.amount)!,
        memo: r.memo.trim() || null,
      })),
    );
  }
}
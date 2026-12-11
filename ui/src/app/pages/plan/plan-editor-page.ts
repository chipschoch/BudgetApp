import { Component, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatRadioModule } from '@angular/material/radio';
import { MatSelectModule } from '@angular/material/select';
import { MatTableModule } from '@angular/material/table';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { errorMessage } from '../../core/api-error.interceptor';
import { Category, MonthPlan, PlanItemInput, SavePlanResult } from '../../core/api.models';
import { monthLabel } from '../../core/dates';
import { centsToInput, formatCents, parseDollars } from '../../core/money';
import { UiService } from '../../core/ui.service';

interface Row {
  categoryId: number | null;
  budget: string;
  isMisc: boolean;
}

@Component({
  selector: 'app-plan-editor-page',
  imports: [
    FormsModule,
    RouterLink,
    MatButtonModule,
    MatCardModule,
    MatCheckboxModule,
    MatFormFieldModule,
    MatIconModule,
    MatInputModule,
    MatRadioModule,
    MatSelectModule,
    MatTableModule,
  ],
  template: `
    <div class="page-header">
      <div>
        <a routerLink="/budget" class="muted">‹ Budget</a>
        <h1>{{ label(month) }} plan</h1>
      </div>
    </div>

    @if (result(); as r) {
      @if (r.removedWithBalance.length > 0) {
        <div class="banner warn">
          These categories were removed but still hold money. Use "Move money" on the Budget page to
          move it elsewhere:
          @for (x of r.removedWithBalance; track x.categoryId) {
            <div>{{ x.name }}: {{ fmt(x.balanceCents) }}</div>
          }
        </div>
      }
    }

    @if (loaded()) {
      @if (plan()?.depositCount) {
        <div class="banner warn">
          This month already has {{ plan()?.depositCount }} deposit(s). Changing the plan only affects
          deposits made afterward. Use "Redistribute" on the Budget page to re-run the existing ones.
        </div>
      }

      <mat-card appearance="outlined">
        <mat-card-content>
          @if (rows.length === 0) {
            <p class="muted">No categories in this plan yet. Add one below.</p>
          } @else {
            <table mat-table [dataSource]="rows">
              <ng-container matColumnDef="category">
                <th mat-header-cell *matHeaderCellDef>Category</th>
                <td mat-cell *matCellDef="let row">
                  <mat-form-field class="cell-field" subscriptSizing="dynamic">
                    <mat-select [(ngModel)]="row.categoryId" aria-label="Category" placeholder="Choose…">
                      @for (c of choicesFor(row); track c.id) { <mat-option [value]="c.id">{{ c.name }}</mat-option> }
                    </mat-select>
                  </mat-form-field>
                </td>
                <td mat-footer-cell *matFooterCellDef>Total budgeted</td>
              </ng-container>

              <ng-container matColumnDef="budget">
                <th mat-header-cell *matHeaderCellDef class="num">Monthly budget</th>
                <td mat-cell *matCellDef="let row" class="num">
                  <mat-form-field class="cell-field" subscriptSizing="dynamic">
                    <input
                      matInput
                      [(ngModel)]="row.budget"
                      [disabled]="row.isMisc"
                      inputmode="decimal"
                      placeholder="0.00"
                      aria-label="Monthly budget"
                      style="text-align: right"
                    />
                    <span matTextPrefix>$&nbsp;</span>
                  </mat-form-field>
                </td>
                <td mat-footer-cell *matFooterCellDef class="num">{{ fmt(total()) }}</td>
              </ng-container>

              <ng-container matColumnDef="misc">
                <th mat-header-cell *matHeaderCellDef>Misc</th>
                <td mat-cell *matCellDef="let row; let i = index">
                  <mat-radio-button name="miscChoice" [checked]="row.isMisc" (change)="setMisc(i)"></mat-radio-button>
                </td>
                <td mat-footer-cell *matFooterCellDef></td>
              </ng-container>

              <ng-container matColumnDef="actions">
                <th mat-header-cell *matHeaderCellDef></th>
                <td mat-cell *matCellDef="let row; let i = index" class="actions">
                  <button mat-icon-button type="button" (click)="move(i, -1)" [disabled]="i === 0" aria-label="Move up">
                    <mat-icon>arrow_upward</mat-icon>
                  </button>
                  <button
                    mat-icon-button
                    type="button"
                    (click)="move(i, 1)"
                    [disabled]="i === rows.length - 1"
                    aria-label="Move down"
                  >
                    <mat-icon>arrow_downward</mat-icon>
                  </button>
                  <button mat-icon-button type="button" class="danger" (click)="remove(i)" aria-label="Remove">
                    <mat-icon>delete</mat-icon>
                  </button>
                </td>
                <td mat-footer-cell *matFooterCellDef></td>
              </ng-container>

              <tr mat-header-row *matHeaderRowDef="columns"></tr>
              <tr mat-row *matRowDef="let row; columns: columns"></tr>
              <tr mat-footer-row *matFooterRowDef="columns"></tr>
            </table>
          }

          <div class="spaced" style="margin-top: 12px">
            <button mat-stroked-button type="button" (click)="addRow()" [disabled]="!canAdd()">
              <mat-icon>add</mat-icon>
              Add category
            </button>
            @if (plan() && !plan()!.exists) {
              <button mat-stroked-button type="button" (click)="copyEarlier()">
                Start from the latest earlier plan
              </button>
            }
          </div>
          <p class="muted">
            The Misc category has no budget. It receives the remainder of each deposit, plus everything
            deposited once the other categories are full.
          </p>
        </mat-card-content>
      </mat-card>

      <mat-card appearance="outlined">
        <mat-card-content>
          <mat-checkbox name="applyForward" [(ngModel)]="applyForward" (ngModelChange)="previewMonths.set(null)">
            Also apply this plan to later months that already have one
          </mat-checkbox>
          @if (applyForward) {
            <div class="spaced" style="margin-top: 12px">
              <mat-form-field subscriptSizing="dynamic">
                <mat-label>Through (optional)</mat-label>
                <input matInput type="month" name="through" [(ngModel)]="through" (ngModelChange)="previewMonths.set(null)" />
              </mat-form-field>
              <button mat-stroked-button type="button" (click)="preview()">Preview</button>
            </div>
            @if (previewMonths(); as months) {
              <p>
                @if (months.length === 0) {
                  No later months have a plan, so nothing will be overwritten.
                } @else {
                  This replaces the plans for: {{ monthList(months) }}.
                }
              </p>
            }
          }
        </mat-card-content>
      </mat-card>

      <div class="spaced">
        <button mat-flat-button type="button" (click)="save()" [disabled]="saving()">Save plan</button>
        <a mat-button routerLink="/budget">Back to budget</a>
      </div>
    }
  `,
})
export class PlanEditorPage {
  private readonly api = inject(ApiService);
  private readonly route = inject(ActivatedRoute);
  private readonly ui = inject(UiService);

  readonly label = monthLabel;
  readonly fmt = formatCents;
  readonly columns = ['category', 'budget', 'misc', 'actions'];

  month = '';
  /** Replaced (not mutated) on structural changes so the table re-renders. */
  rows: Row[] = [];
  applyForward = false;
  through = '';

  readonly categories = signal<Category[]>([]);
  readonly plan = signal<MonthPlan | null>(null);
  readonly loaded = signal(false);
  readonly saving = signal(false);
  readonly result = signal<SavePlanResult | null>(null);
  readonly previewMonths = signal<string[] | null>(null);

  constructor() {
    this.route.paramMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      this.month = (params.get('month') ?? '').slice(0, 7);
      void this.load();
    });
  }

  async load(): Promise<void> {
    this.loaded.set(false);
    try {
      const [plan, categories] = await Promise.all([
        firstValueFrom(this.api.getPlan(this.month)),
        firstValueFrom(this.api.getCategories(false)),
      ]);
      this.plan.set(plan);
      this.categories.set(categories);
      this.rows = plan.exists
        ? plan.items.map((i) => ({
            categoryId: i.categoryId,
            budget: i.isMisc ? '' : centsToInput(i.budgetCents),
            isMisc: i.isMisc,
          }))
        : this.suggestedRows(categories);
      this.loaded.set(true);
    } catch (e) {
      this.ui.error(errorMessage(e));
    }
  }

  /** For a month with no plan: every active category at $0, with one marked Misc. */
  private suggestedRows(categories: Category[]): Row[] {
    if (categories.length === 0) return [];
    const miscIndex = categories.findIndex((c) => /misc/i.test(c.name));
    const misc = miscIndex >= 0 ? miscIndex : categories.length - 1;
    return categories.map((c, i) => ({
      categoryId: c.id,
      budget: i === misc ? '' : '0.00',
      isMisc: i === misc,
    }));
  }

  /** Categories this row may pick: active ones not already used by another row. */
  choicesFor(row: Row): Category[] {
    const used = new Set(this.rows.filter((r) => r !== row && r.categoryId !== null).map((r) => r.categoryId));
    return this.categories().filter((c) => !used.has(c.id));
  }

  canAdd(): boolean {
    const used = new Set(this.rows.map((r) => r.categoryId));
    return this.categories().some((c) => !used.has(c.id));
  }

  total(): number {
    return this.rows.reduce((sum, r) => sum + (r.isMisc ? 0 : (parseDollars(r.budget) ?? 0)), 0);
  }

  addRow(): void {
    this.rows = [...this.rows, { categoryId: null, budget: '0.00', isMisc: this.rows.length === 0 }];
  }

  remove(i: number): void {
    const removed = this.rows[i];
    const next = this.rows.filter((_, idx) => idx !== i);
    // Keep exactly one Misc selected when possible.
    if (removed?.isMisc && next.length > 0) next[next.length - 1]!.isMisc = true;
    this.rows = next;
  }

  move(i: number, delta: number): void {
    const j = i + delta;
    if (j < 0 || j >= this.rows.length) return;
    const next = [...this.rows];
    [next[i], next[j]] = [next[j]!, next[i]!];
    this.rows = next;
  }

  setMisc(i: number): void {
    this.rows.forEach((r, idx) => {
      r.isMisc = idx === i;
      if (r.isMisc) r.budget = '';
      else if (r.budget === '') r.budget = '0.00';
    });
    this.rows = [...this.rows];
  }

  monthList(months: string[]): string {
    return months.map(monthLabel).join(', ');
  }

  async preview(): Promise<void> {
    try {
      const r = await firstValueFrom(this.api.previewApplyForward(this.month, this.through || undefined));
      this.previewMonths.set(r.months);
    } catch (e) {
      this.ui.error(errorMessage(e));
    }
  }

  async copyEarlier(): Promise<void> {
    try {
      await firstValueFrom(this.api.rollForwardPlan(this.month));
      await this.load();
    } catch (e) {
      this.ui.error(errorMessage(e));
    }
  }

  async save(): Promise<void> {
    this.result.set(null);
    try {
      const items = this.buildItems();
      this.saving.set(true);
      const result = await firstValueFrom(
        this.api.savePlan(this.month, {
          items,
          ...(this.applyForward ? { applyForward: true, ...(this.through ? { through: this.through } : {}) } : {}),
        })
      );
      this.result.set(result);
      this.plan.set(result.plan);
      this.rows = result.plan.items.map((i) => ({
        categoryId: i.categoryId,
        budget: i.isMisc ? '' : centsToInput(i.budgetCents),
        isMisc: i.isMisc,
      }));
      this.previewMonths.set(null);
      this.ui.ok(
        result.monthsUpdated > 0
          ? `Plan saved and applied to ${result.monthsUpdated} later month(s).`
          : 'Plan saved.'
      );
    } catch (e) {
      this.ui.error(errorMessage(e));
    } finally {
      this.saving.set(false);
    }
  }

  private buildItems(): PlanItemInput[] {
    if (this.rows.length === 0) throw new Error('Add at least one category');
    if (this.rows.filter((r) => r.isMisc).length !== 1) throw new Error('Choose exactly one Misc category');

    return this.rows.map((r, i) => {
      if (r.categoryId === null) throw new Error(`Row ${i + 1}: choose a category`);
      let budgetCents = 0;
      if (!r.isMisc) {
        const parsed = parseDollars(r.budget || '0');
        if (parsed === null || parsed < 0) throw new Error(`Row ${i + 1}: enter a valid budget amount`);
        budgetCents = parsed;
      }
      return { categoryId: r.categoryId, budgetCents, isMisc: r.isMisc, sortOrder: i };
    });
  }
}

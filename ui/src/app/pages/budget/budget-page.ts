import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { MatSelectModule } from '@angular/material/select';
import { MatTableModule } from '@angular/material/table';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { errorMessage } from '../../core/api-error.interceptor';
import { Category, MonthFundingRow, MonthPlan, RegisterEntry } from '../../core/api.models';
import { currentMonth, monthLabel, shiftMonth, today } from '../../core/dates';
import { formatCents, parseDollars } from '../../core/money';
import { UiService } from '../../core/ui.service';

type FundingView = MonthFundingRow & { balanceCents: number };

@Component({
  selector: 'app-budget-page',
  imports: [
    FormsModule,
    RouterLink,
    MatButtonModule,
    MatCardModule,
    MatFormFieldModule,
    MatIconModule,
    MatInputModule,
    MatProgressBarModule,
    MatSelectModule,
    MatTableModule,
  ],
  template: `
    <div class="page-header">
      <h1>Budget</h1>
      <div class="spaced">
        <button mat-icon-button type="button" (click)="shift(-1)" aria-label="Previous month">
          <mat-icon>chevron_left</mat-icon>
        </button>
        <mat-form-field subscriptSizing="dynamic">
          <mat-label>Month</mat-label>
          <input matInput type="month" name="month" [ngModel]="month()" (ngModelChange)="setMonth($event)" />
        </mat-form-field>
        <button mat-icon-button type="button" (click)="shift(1)" aria-label="Next month">
          <mat-icon>chevron_right</mat-icon>
        </button>
      </div>
    </div>

    @if (plan(); as p) {
      @if (!p.exists) {
        <mat-card appearance="outlined">
          <mat-card-header><mat-card-title>{{ label(month()) }} has no plan yet</mat-card-title></mat-card-header>
          <mat-card-content>
            <p class="muted">
              A plan says which categories are in the month's budget and how much each one needs.
              Deposits are spread across it.
            </p>
            <div class="spaced">
              <button mat-flat-button type="button" (click)="rollForward()">Copy the latest earlier plan</button>
              <a mat-stroked-button [routerLink]="['/budget', month(), 'plan']">Create a plan</a>
            </div>
          </mat-card-content>
        </mat-card>
      } @else {
        <mat-card appearance="outlined">
          <mat-card-header>
            <mat-card-title>{{ label(month()) }}</mat-card-title>
          </mat-card-header>
          <mat-card-content>
            <div class="spaced" style="justify-content: flex-end; margin-bottom: 8px">
              @if (p.depositCount > 0) {
                <button mat-stroked-button type="button" (click)="reallocate(p)">
                  Redistribute {{ p.depositCount }} deposit{{ p.depositCount === 1 ? '' : 's' }}
                </button>
              }
              <a mat-flat-button [routerLink]="['/budget', month(), 'plan']">
                <mat-icon>edit</mat-icon>
                Edit plan
              </a>
            </div>

            <table mat-table [dataSource]="rows()">
              <ng-container matColumnDef="name">
                <th mat-header-cell *matHeaderCellDef>Category</th>
                <td mat-cell *matCellDef="let r">
                  {{ r.name }}
                  @if (r.isMisc) { <span class="tag">Misc</span> }
                </td>
                <td mat-footer-cell *matFooterCellDef>Total</td>
              </ng-container>

              <ng-container matColumnDef="budget">
                <th mat-header-cell *matHeaderCellDef class="num">Budget</th>
                <td mat-cell *matCellDef="let r" class="num">{{ r.isMisc ? '' : fmt(r.budgetCents) }}</td>
                <td mat-footer-cell *matFooterCellDef class="num">{{ fmt(totals().budget) }}</td>
              </ng-container>

              <ng-container matColumnDef="funded">
                <th mat-header-cell *matHeaderCellDef class="num">Funded</th>
                <td mat-cell *matCellDef="let r" class="num">{{ fmt(r.fundedCents) }}</td>
                <td mat-footer-cell *matFooterCellDef class="num">{{ fmt(totals().funded) }}</td>
              </ng-container>

              <ng-container matColumnDef="remaining">
                <th mat-header-cell *matHeaderCellDef class="num">Still needed</th>
                <td mat-cell *matCellDef="let r" class="num">{{ r.isMisc ? '' : fmt(r.remainingCents) }}</td>
                <td mat-footer-cell *matFooterCellDef class="num">{{ fmt(totals().remaining) }}</td>
              </ng-container>

              <ng-container matColumnDef="available">
                <th mat-header-cell *matHeaderCellDef class="num">Available</th>
                <td mat-cell *matCellDef="let r" class="num" [class.neg]="r.balanceCents < 0">{{ fmt(r.balanceCents) }}</td>
                <td mat-footer-cell *matFooterCellDef class="num">{{ fmt(totals().available) }}</td>
              </ng-container>

              <ng-container matColumnDef="progress">
                <th mat-header-cell *matHeaderCellDef>Progress</th>
                <td mat-cell *matCellDef="let r" class="progress-cell">
                  @if (!r.isMisc) {
                    <mat-progress-bar mode="determinate" [value]="pct(r)"></mat-progress-bar>
                  }
                </td>
                <td mat-footer-cell *matFooterCellDef></td>
              </ng-container>

              <tr mat-header-row *matHeaderRowDef="columns"></tr>
              <tr mat-row *matRowDef="let row; columns: columns"></tr>
              <tr mat-footer-row *matFooterRowDef="columns"></tr>
            </table>

            <p class="muted">
              Funded is what this month's deposits have given each category. Available is each
              category's all-time balance, which carries over between months.
            </p>
          </mat-card-content>
        </mat-card>
      }
    }

    <mat-card appearance="outlined">
      <mat-card-header><mat-card-title>Move money between categories</mat-card-title></mat-card-header>
      <mat-card-content>
        <form class="form-grid" (ngSubmit)="submitMove()">
          <mat-form-field>
            <mat-label>From</mat-label>
            <mat-select name="moveFrom" [(ngModel)]="move.fromId">
              @for (c of categories(); track c.id) {
                <mat-option [value]="c.id">{{ c.name }} ({{ fmt(c.balanceCents) }})</mat-option>
              }
            </mat-select>
          </mat-form-field>
          <mat-form-field>
            <mat-label>To</mat-label>
            <mat-select name="moveTo" [(ngModel)]="move.toId">
              @for (c of activeCategories(); track c.id) { <mat-option [value]="c.id">{{ c.name }}</mat-option> }
            </mat-select>
          </mat-form-field>
          <mat-form-field>
            <mat-label>Amount</mat-label>
            <input matInput name="moveAmount" [(ngModel)]="move.amount" inputmode="decimal" placeholder="0.00" />
            <span matTextPrefix>$&nbsp;</span>
          </mat-form-field>
          <mat-form-field>
            <mat-label>Date</mat-label>
            <input matInput type="date" name="moveDate" [(ngModel)]="move.date" />
          </mat-form-field>
          <mat-form-field>
            <mat-label>Memo</mat-label>
            <input matInput name="moveMemo" [(ngModel)]="move.memo" />
          </mat-form-field>
          <div class="spaced">
            <button mat-flat-button type="submit">Move money</button>
          </div>
        </form>

        @if (moves().length > 0) {
          <h3 style="margin: 16px 0 4px">Moves in {{ label(month()) }}</h3>
          @for (m of moves(); track m.id) {
            <div class="list-row">
              <span>
                {{ m.txnDate }} · {{ moveSummary(m) }}
                @if (m.memo) { <span class="muted"> · {{ m.memo }}</span> }
              </span>
              <button mat-icon-button type="button" class="danger" (click)="deleteMove(m)" aria-label="Delete move">
                <mat-icon>delete</mat-icon>
              </button>
            </div>
          }
        }
      </mat-card-content>
    </mat-card>
  `,
})
export class BudgetPage implements OnInit {
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);

  readonly fmt = formatCents;
  readonly label = monthLabel;
  readonly columns = ['name', 'budget', 'funded', 'remaining', 'available', 'progress'];

  readonly month = signal(currentMonth());
  readonly plan = signal<MonthPlan | null>(null);
  readonly funding = signal<MonthFundingRow[]>([]);
  readonly categories = signal<Category[]>([]);
  readonly moves = signal<RegisterEntry[]>([]);

  readonly activeCategories = computed(() => this.categories().filter((c) => c.isActive));

  readonly rows = computed<FundingView[]>(() => {
    const balances = new Map(this.categories().map((c) => [c.id, c.balanceCents] as const));
    return this.funding().map((r) => ({ ...r, balanceCents: balances.get(r.categoryId) ?? 0 }));
  });

  readonly totals = computed(() => {
    const rows = this.rows();
    return {
      budget: rows.reduce((s, r) => s + r.budgetCents, 0),
      funded: rows.reduce((s, r) => s + r.fundedCents, 0),
      remaining: rows.reduce((s, r) => s + r.remainingCents, 0),
      available: rows.reduce((s, r) => s + r.balanceCents, 0),
    };
  });

  move: { fromId: number | null; toId: number | null; amount: string; date: string; memo: string } = {
    fromId: null,
    toId: null,
    amount: '',
    date: today(),
    memo: '',
  };

  ngOnInit(): void {
    void this.load();
  }

  shift(delta: number): void {
    this.setMonth(shiftMonth(this.month(), delta));
  }

  setMonth(value: string): void {
    if (!value) return;
    this.month.set(value);
    // Default new moves to today for the current month, otherwise the 1st.
    this.move.date = value === currentMonth() ? today() : `${value}-01`;
    void this.load();
  }

  pct(r: MonthFundingRow): number {
    return r.budgetCents > 0 ? Math.min(100, Math.round((100 * r.fundedCents) / r.budgetCents)) : 0;
  }

  moveSummary(m: RegisterEntry): string {
    const from = m.categories.find((c) => c.amountCents < 0);
    const to = m.categories.find((c) => c.amountCents > 0);
    const amount = to ? formatCents(to.amountCents) : '';
    return `${amount}: ${from?.name ?? '?'} → ${to?.name ?? '?'}`;
  }

  async load(): Promise<void> {
    const m = this.month();
    try {
      const [plan, funding, categories, moves] = await Promise.all([
        firstValueFrom(this.api.getPlan(m)),
        firstValueFrom(this.api.getMonthFunding(m)),
        firstValueFrom(this.api.getCategories(true)),
        firstValueFrom(this.api.getTransactions({ kind: 'envelope_move', range: "date-this-month"})),
      ]);
      if (m !== this.month()) return; // the user moved on while this was loading
      this.plan.set(plan);
      this.funding.set(funding);
      this.categories.set(categories);
      this.moves.set(moves);
    } catch (e) {
      this.ui.error(errorMessage(e));
    }
  }

  private async act(fn: () => Promise<string | void>): Promise<void> {
    try {
      const message = await fn();
      if (message) this.ui.ok(message);
      await this.load();
    } catch (e) {
      this.ui.error(errorMessage(e));
    }
  }

  rollForward(): Promise<void> {
    return this.act(async () => {
      await firstValueFrom(this.api.rollForwardPlan(this.month()));
      return `Copied the latest earlier plan into ${monthLabel(this.month())}.`;
    });
  }

  async reallocate(p: MonthPlan): Promise<void> {
    const ok = await this.ui.confirm({
      title: 'Redistribute deposits?',
      message:
        `Re-run allocation for the ${p.depositCount} deposit(s) in ${monthLabel(this.month())} ` +
        `using the current plan. Their category splits will be rewritten.`,
      confirmLabel: 'Redistribute',
    });
    if (!ok) return;
    await this.act(async () => {
      const r = await firstValueFrom(this.api.reallocateMonth(this.month()));
      return `Redistributed ${r.depositsReallocated} deposit(s).`;
    });
  }

  submitMove(): Promise<void> {
    return this.act(async () => {
      const cents = parseDollars(this.move.amount);
      if (this.move.fromId === null || this.move.toId === null) throw new Error('Choose both categories');
      if (cents === null || cents <= 0) throw new Error('Enter an amount greater than zero');
      await firstValueFrom(
        this.api.createEnvelopeMove({
          txnDate: this.move.date,
          fromCategoryId: this.move.fromId,
          toCategoryId: this.move.toId,
          amountCents: cents,
          memo: this.move.memo.trim() || null,
        })
      );
      this.move.amount = '';
      this.move.memo = '';
      return 'Money moved.';
    });
  }

  async deleteMove(m: RegisterEntry): Promise<void> {
    const ok = await this.ui.confirm({
      title: 'Delete this move?',
      message: this.moveSummary(m),
      confirmLabel: 'Delete',
    });
    if (!ok) return;
    await this.act(async () => {
      await firstValueFrom(this.api.deleteEnvelopeMove(m.id));
    });
  }
}

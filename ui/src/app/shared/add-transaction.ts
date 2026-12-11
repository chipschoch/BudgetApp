import { Component, OnInit, computed, effect, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatTabsModule } from '@angular/material/tabs';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../core/api.service';
import { errorMessage } from '../core/api-error.interceptor';
import { Account, Category, Deposit } from '../core/api.models';
import { today } from '../core/dates';
import { formatCents, parseDollars } from '../core/money';
import { UiService } from '../core/ui.service';

type SplitRow = { categoryId: number | null; amount: string };

/**
 * The "add a transaction to this account" form: purchase or refund (with
 * optional splits), deposit, and transfer. Emits `saved` after each success.
 */
@Component({
  selector: 'app-add-transaction',
  imports: [
    FormsModule,
    RouterLink,
    MatButtonModule,
    MatCardModule,
    MatCheckboxModule,
    MatFormFieldModule,
    MatIconModule,
    MatInputModule,
    MatSelectModule,
    MatTabsModule,
  ],
  template: `
    <mat-card appearance="outlined">
      <mat-card-header><mat-card-title>Add transaction</mat-card-title></mat-card-header>
      <mat-card-content>
        @if (!loaded()) {
          <p class="muted">Loading…</p>
        } @else if (!canAdd()) {
          <p class="muted">This account is closed. Reopen it on the Accounts page to add transactions.</p>
        } @else {
          <mat-tab-group animationDuration="0ms">
            <mat-tab label="Purchase / refund">
              <div class="tab-body">
                @if (categories().length === 0) {
                  <p class="muted">You have no categories yet. <a routerLink="/categories">Create one</a> first.</p>
                }
                <form class="form-grid" (ngSubmit)="submitPurchase()">
                  <mat-form-field>
                    <mat-label>Type</mat-label>
                    <mat-select name="pKind" [(ngModel)]="pf.kind">
                      <mat-option value="purchase">Purchase</mat-option>
                      <mat-option value="refund">Refund</mat-option>
                    </mat-select>
                  </mat-form-field>
                  <mat-form-field>
                    <mat-label>Date</mat-label>
                    <input matInput type="date" name="pDate" [(ngModel)]="pf.date" required />
                  </mat-form-field>
                  <mat-form-field>
                    <mat-label>Payee</mat-label>
                    <input matInput name="pPayee" [(ngModel)]="pf.payee" />
                  </mat-form-field>
                  <mat-form-field>
                    <mat-label>Amount</mat-label>
                    <input matInput name="pAmount" [(ngModel)]="pf.amount" inputmode="decimal" placeholder="0.00" required />
                    <span matTextPrefix>$&nbsp;</span>
                  </mat-form-field>
                  @if (!pf.split) {
                    <mat-form-field>
                      <mat-label>Category</mat-label>
                      <mat-select name="pCategory" [(ngModel)]="pf.categoryId">
                        @for (c of categories(); track c.id) { <mat-option [value]="c.id">{{ c.name }}</mat-option> }
                      </mat-select>
                    </mat-form-field>
                  }
                  <mat-form-field>
                    <mat-label>Memo</mat-label>
                    <input matInput name="pMemo" [(ngModel)]="pf.memo" />
                  </mat-form-field>
                  <mat-checkbox class="check" name="pSplit" [(ngModel)]="pf.split" (ngModelChange)="onSplitToggle()">
                    Split across categories
                  </mat-checkbox>

                  @if (pf.split) {
                    <div class="wide">
                      @for (s of pf.splits; track $index; let i = $index) {
                        <div class="split-row">
                          <mat-form-field>
                            <mat-label>Category</mat-label>
                            <mat-select [name]="'splitCat' + i" [(ngModel)]="s.categoryId">
                              @for (c of categories(); track c.id) { <mat-option [value]="c.id">{{ c.name }}</mat-option> }
                            </mat-select>
                          </mat-form-field>
                          <mat-form-field>
                            <mat-label>Amount</mat-label>
                            <input matInput [name]="'splitAmt' + i" [(ngModel)]="s.amount" inputmode="decimal" placeholder="0.00" />
                            <span matTextPrefix>$&nbsp;</span>
                          </mat-form-field>
                          <button mat-icon-button type="button" class="danger" (click)="removeSplit(i)" aria-label="Remove split">
                            <mat-icon>close</mat-icon>
                          </button>
                        </div>
                      }
                      <div class="spaced">
                        <button mat-stroked-button type="button" (click)="addSplit()">
                          <mat-icon>add</mat-icon>
                          Add split
                        </button>
                        <span class="muted">Unassigned: {{ unassigned() }}</span>
                      </div>
                    </div>
                  }

                  <div class="wide spaced">
                    <button mat-flat-button type="submit">Add {{ pf.kind }}</button>
                  </div>
                </form>
              </div>
            </mat-tab>

            <mat-tab label="Deposit">
              <div class="tab-body">
                <form class="form-grid" (ngSubmit)="submitDeposit()">
                  <mat-form-field>
                    <mat-label>Date</mat-label>
                    <input matInput type="date" name="dDate" [(ngModel)]="df.date" required />
                  </mat-form-field>
                  <mat-form-field>
                    <mat-label>Payee</mat-label>
                    <input matInput name="dPayee" [(ngModel)]="df.payee" />
                  </mat-form-field>
                  <mat-form-field>
                    <mat-label>Amount</mat-label>
                    <input matInput name="dAmount" [(ngModel)]="df.amount" inputmode="decimal" placeholder="0.00" required />
                    <span matTextPrefix>$&nbsp;</span>
                  </mat-form-field>
                  <mat-form-field>
                    <mat-label>Memo</mat-label>
                    <input matInput name="dMemo" [(ngModel)]="df.memo" />
                  </mat-form-field>
                  <div class="wide spaced">
                    <button mat-flat-button type="submit">Add deposit</button>
                  </div>
                </form>
                <p class="muted">
                  The deposit is spread across the month's plan automatically, so the month needs a plan
                  (Budget → Edit plan).
                </p>
                @if (lastDeposit(); as d) {
                  <div class="banner ok">
                    Deposited {{ fmt(d.totalCents) }}, allocated:
                    @for (s of d.splits; track s.categoryId) {
                      <div>{{ s.categoryName }}: {{ fmt(s.amountCents) }}</div>
                    }
                  </div>
                }
              </div>
            </mat-tab>

            <mat-tab label="Transfer">
              <div class="tab-body">
                <form class="form-grid" (ngSubmit)="submitTransfer()">
                  <mat-form-field>
                    <mat-label>Direction</mat-label>
                    <mat-select name="tDir" [(ngModel)]="tf.direction">
                      <mat-option value="out">Out of this account</mat-option>
                      <mat-option value="in">Into this account</mat-option>
                    </mat-select>
                  </mat-form-field>
                  <mat-form-field>
                    <mat-label>{{ tf.direction === 'out' ? 'To account' : 'From account' }}</mat-label>
                    <mat-select name="tOther" [(ngModel)]="tf.otherId">
                      @for (o of otherAccounts(); track o.id) { <mat-option [value]="o.id">{{ o.name }}</mat-option> }
                    </mat-select>
                  </mat-form-field>
                  <mat-form-field>
                    <mat-label>Date</mat-label>
                    <input matInput type="date" name="tDate" [(ngModel)]="tf.date" required />
                  </mat-form-field>
                  <mat-form-field>
                    <mat-label>Amount</mat-label>
                    <input matInput name="tAmount" [(ngModel)]="tf.amount" inputmode="decimal" placeholder="0.00" required />
                    <span matTextPrefix>$&nbsp;</span>
                  </mat-form-field>
                  <mat-form-field>
                    <mat-label>Memo</mat-label>
                    <input matInput name="tMemo" [(ngModel)]="tf.memo" />
                  </mat-form-field>
                  <div class="wide spaced">
                    <button mat-flat-button type="submit">Add transfer</button>
                  </div>
                </form>
                <p class="muted">
                  Transfers don't change envelope balances, so paying a credit card from checking is a transfer.
                </p>
              </div>
            </mat-tab>
          </mat-tab-group>
        }
      </mat-card-content>
    </mat-card>
  `,
})
export class AddTransaction implements OnInit {
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);

  /** The account the transaction is added to. */
  readonly accountId = input.required<number>();
  /** Emitted after a transaction is saved, so the parent can refresh. */
  readonly saved = output<void>();

  readonly fmt = formatCents;

  readonly accounts = signal<Account[]>([]);
  readonly categories = signal<Category[]>([]);
  readonly loaded = signal(false);
  readonly lastDeposit = signal<Deposit | null>(null);

  /** Open accounts only are listed, so the account must be among them. */
  readonly canAdd = computed(() => this.accounts().some((a) => a.id === this.accountId()));
  readonly otherAccounts = computed(() => this.accounts().filter((a) => a.id !== this.accountId()));

  pf: {
    kind: 'purchase' | 'refund';
    date: string;
    payee: string;
    amount: string;
    categoryId: number | null;
    memo: string;
    split: boolean;
    splits: SplitRow[];
  } = { kind: 'purchase', date: today(), payee: '', amount: '', categoryId: null, memo: '', split: false, splits: [] };

  df = { date: today(), payee: '', amount: '', memo: '' };

  tf: { direction: 'out' | 'in'; otherId: number | null; date: string; amount: string; memo: string } = {
    direction: 'out',
    otherId: null,
    date: today(),
    amount: '',
    memo: '',
  };

  constructor() {
    // Switching accounts clears anything that belonged to the previous one.
    effect(() => {
      this.accountId();
      this.tf.otherId = null;
      this.lastDeposit.set(null);
    });
  }

  ngOnInit(): void {
    void this.loadLookups();
  }

  private async loadLookups(): Promise<void> {
    try {
      const [accounts, categories] = await Promise.all([
        firstValueFrom(this.api.getAccounts(false)),
        firstValueFrom(this.api.getCategories(false)),
      ]);
      this.accounts.set(accounts);
      this.categories.set(categories);
    } catch (e) {
      this.ui.error(errorMessage(e));
    } finally {
      this.loaded.set(true);
    }
  }

  /** Run a save, show its result, and tell the parent to refresh. */
  private async act(fn: () => Promise<string | void>): Promise<void> {
    try {
      const message = await fn();
      if (message) this.ui.ok(message);
      this.saved.emit();
    } catch (e) {
      this.ui.error(errorMessage(e));
    }
  }

  // ---- Purchase / refund ---------------------------------------------------

  onSplitToggle(): void {
    if (this.pf.split && this.pf.splits.length === 0) {
      this.pf.splits = [
        { categoryId: this.pf.categoryId, amount: '' },
        { categoryId: null, amount: '' },
      ];
    }
  }

  addSplit(): void {
    this.pf.splits.push({ categoryId: null, amount: '' });
  }

  removeSplit(i: number): void {
    this.pf.splits.splice(i, 1);
  }

  unassigned(): string {
    const total = parseDollars(this.pf.amount);
    if (total === null) return '—';
    const assigned = this.pf.splits.reduce((sum, s) => sum + (parseDollars(s.amount) ?? 0), 0);
    return formatCents(total - assigned);
  }

  submitPurchase(): Promise<void> {
    return this.act(async () => {
      const amount = parseDollars(this.pf.amount);
      if (amount === null || amount <= 0) throw new Error('Enter an amount greater than zero');
      const sign = this.pf.kind === 'purchase' ? -1 : 1;
      const kind = this.pf.kind;

      const base = {
        accountId: this.accountId(),
        txnDate: this.pf.date,
        amountCents: sign * amount,
        payee: this.pf.payee.trim() || null,
        memo: this.pf.memo.trim() || null,
      };

      if (!this.pf.split) {
        if (this.pf.categoryId === null) throw new Error('Choose a category');
        await firstValueFrom(this.api.createPurchase({ ...base, categoryId: this.pf.categoryId }));
      } else {
        const splits = this.pf.splits.map((s, i) => {
          const cents = parseDollars(s.amount);
          if (s.categoryId === null) throw new Error(`Split ${i + 1}: choose a category`);
          if (cents === null || cents <= 0) throw new Error(`Split ${i + 1}: enter an amount greater than zero`);
          return { categoryId: s.categoryId, amountCents: sign * cents };
        });
        const sum = splits.reduce((s, x) => s + Math.abs(x.amountCents), 0);
        if (sum !== amount) {
          throw new Error(`Splits add up to ${formatCents(sum)} but the amount is ${formatCents(amount)}`);
        }
        await firstValueFrom(this.api.createPurchase({ ...base, splits }));
      }

      this.pf = { ...this.pf, payee: '', amount: '', memo: '', categoryId: null, split: false, splits: [] };
      return kind === 'purchase' ? 'Purchase added.' : 'Refund added.';
    });
  }

  // ---- Deposit -------------------------------------------------------------

  submitDeposit(): Promise<void> {
    return this.act(async () => {
      const amount = parseDollars(this.df.amount);
      if (amount === null || amount <= 0) throw new Error('Enter an amount greater than zero');
      const deposit = await firstValueFrom(
        this.api.createDeposit({
          accountId: this.accountId(),
          txnDate: this.df.date,
          amountCents: amount,
          payee: this.df.payee.trim() || null,
          memo: this.df.memo.trim() || null,
        })
      );
      this.lastDeposit.set(deposit);
      this.df = { ...this.df, payee: '', amount: '', memo: '' };
      return 'Deposit added.';
    });
  }

  // ---- Transfer ------------------------------------------------------------

  submitTransfer(): Promise<void> {
    return this.act(async () => {
      const amount = parseDollars(this.tf.amount);
      if (amount === null || amount <= 0) throw new Error('Enter an amount greater than zero');
      if (this.tf.otherId === null) throw new Error('Choose the other account');

      const out = this.tf.direction === 'out';
      await firstValueFrom(
        this.api.createTransfer({
          fromAccountId: out ? this.accountId() : this.tf.otherId,
          toAccountId: out ? this.tf.otherId : this.accountId(),
          txnDate: this.tf.date,
          amountCents: amount,
          memo: this.tf.memo.trim() || null,
        })
      );
      this.tf = { ...this.tf, amount: '', memo: '' };
      return 'Transfer added.';
    });
  }
}

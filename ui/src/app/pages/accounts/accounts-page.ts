import { Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatTableModule } from '@angular/material/table';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { errorMessage } from '../../core/api-error.interceptor';
import { ACCOUNT_TYPES, Account, AccountType } from '../../core/api.models';
import { UiService } from '../../core/ui.service';
import { formatCents, parseDollars } from '../../core/money';

@Component({
  selector: 'app-accounts-page',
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
    MatTableModule,
  ],
  template: `
    <div class="page-header">
      <h1>Accounts</h1>
      <mat-checkbox name="closed" [ngModel]="includeClosed()" (ngModelChange)="setIncludeClosed($event)">
        Show closed
      </mat-checkbox>
    </div>

    <mat-card appearance="outlined">
      <mat-card-header><mat-card-title>New account</mat-card-title></mat-card-header>
      <mat-card-content>
        <form class="form-grid" (ngSubmit)="create()">
          <mat-form-field>
            <mat-label>Name</mat-label>
            <input matInput name="name" [(ngModel)]="form.name" maxlength="100" required />
          </mat-form-field>
          <mat-form-field>
            <mat-label>Type</mat-label>
            <mat-select name="type" [(ngModel)]="form.type">
              @for (t of types; track t.value) { <mat-option [value]="t.value">{{ t.label }}</mat-option> }
            </mat-select>
          </mat-form-field>
          <mat-form-field>
            <mat-label>Opening balance</mat-label>
            <input matInput name="opening" [(ngModel)]="form.opening" inputmode="decimal" placeholder="0.00" />
            <span matTextPrefix>$&nbsp;</span>
          </mat-form-field>
          <div class="spaced">
            <button mat-flat-button type="submit" [disabled]="!form.name.trim()">Add account</button>
          </div>
        </form>
        <p class="muted">
          Use a negative opening balance for a credit card or loan that already has a balance owed.
        </p>
      </mat-card-content>
    </mat-card>

    <mat-card appearance="outlined">
      <table mat-table [dataSource]="accounts()">
        <ng-container matColumnDef="name">
          <th mat-header-cell *matHeaderCellDef>Name</th>
          <td mat-cell *matCellDef="let a">
            @if (editingId === a.id) {
              <form class="spaced" (ngSubmit)="saveRename(a)">
                <mat-form-field subscriptSizing="dynamic">
                  <mat-label>Name</mat-label>
                  <input matInput name="editName" [(ngModel)]="editName" maxlength="100" required />
                </mat-form-field>
                <button mat-flat-button type="submit">Save</button>
                <button mat-button type="button" (click)="editingId = null">Cancel</button>
              </form>
            } @else {
              <a [routerLink]="['/accounts', a.id]">{{ a.name }}</a>
              @if (a.isClosed) { <span class="tag">closed</span> }
            }
          </td>
        </ng-container>

        <ng-container matColumnDef="type">
          <th mat-header-cell *matHeaderCellDef>Type</th>
          <td mat-cell *matCellDef="let a">{{ typeLabel(a.type) }}</td>
        </ng-container>

        <ng-container matColumnDef="balance">
          <th mat-header-cell *matHeaderCellDef class="num">Balance</th>
          <td mat-cell *matCellDef="let a" class="num" [class.neg]="a.balanceCents < 0">{{ fmt(a.balanceCents) }}</td>
        </ng-container>

        <ng-container matColumnDef="actions">
          <th mat-header-cell *matHeaderCellDef></th>
          <td mat-cell *matCellDef="let a" class="actions">
            @if (editingId !== a.id) {
              @if (!a.isClosed) {
                <a mat-button [routerLink]="['/transactions/new']" [queryParams]="{ account: a.id }">Add transaction</a>
              }
              <button mat-button type="button" (click)="startRename(a)">Rename</button>
              @if (a.isClosed) {
                <button mat-button type="button" (click)="reopen(a)">Reopen</button>
              } @else {
                <button mat-button type="button" class="danger" (click)="close(a)">Close</button>
              }
            }
          </td>
        </ng-container>

        <tr mat-header-row *matHeaderRowDef="columns"></tr>
        <tr mat-row *matRowDef="let row; columns: columns" [class.dim]="row.isClosed"></tr>
        <tr class="mat-row" *matNoDataRow>
          <td class="mat-cell muted" [attr.colspan]="columns.length">No accounts yet.</td>
        </tr>
      </table>
    </mat-card>
  `,
})
export class AccountsPage implements OnInit {
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);

  readonly fmt = formatCents;
  readonly types = ACCOUNT_TYPES;
  readonly columns = ['name', 'type', 'balance', 'actions'];
  readonly accounts = signal<Account[]>([]);
  readonly includeClosed = signal(false);

  form: { name: string; type: AccountType; opening: string } = { name: '', type: 'checking', opening: '' };
  editingId: number | null = null;
  editName = '';

  ngOnInit(): void {
    void this.load();
  }

  typeLabel(type: AccountType): string {
    return this.types.find((t) => t.value === type)?.label ?? type;
  }

  setIncludeClosed(value: boolean): void {
    this.includeClosed.set(value);
    void this.load();
  }

  async load(): Promise<void> {
    try {
      this.accounts.set(await firstValueFrom(this.api.getAccounts(this.includeClosed())));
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

  create(): Promise<void> {
    return this.act(async () => {
      let openingBalanceCents = 0;
      if (this.form.opening.trim() !== '') {
        const parsed = parseDollars(this.form.opening);
        if (parsed === null) throw new Error('Opening balance is not a valid amount');
        openingBalanceCents = parsed;
      }
      const created = await firstValueFrom(
        this.api.createAccount({ name: this.form.name, type: this.form.type, openingBalanceCents })
      );
      this.form = { name: '', type: this.form.type, opening: '' };
      return `Added "${created.name}".`;
    });
  }

  startRename(a: Account): void {
    this.editingId = a.id;
    this.editName = a.name;
  }

  saveRename(a: Account): Promise<void> {
    return this.act(async () => {
      await firstValueFrom(this.api.updateAccount(a.id, { name: this.editName }));
      this.editingId = null;
    });
  }

  close(a: Account): Promise<void> {
    return this.act(async () => {
      await firstValueFrom(this.api.closeAccount(a.id));
      return `"${a.name}" closed.`;
    });
  }

  reopen(a: Account): Promise<void> {
    return this.act(async () => {
      await firstValueFrom(this.api.reopenAccount(a.id));
      return `"${a.name}" reopened.`;
    });
  }
}

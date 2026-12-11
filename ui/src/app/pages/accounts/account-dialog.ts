import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MAT_DIALOG_DATA, MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { errorMessage } from '../../core/api-error.interceptor';
import { ACCOUNT_TYPES, Account, AccountType } from '../../core/api.models';
import { parseDollars } from '../../core/money';

/** Pass `account` to edit it; omit it to add a new account. */
export interface AccountDialogData {
  account?: Account;
}

/** Add or edit an account. Saves itself and closes with the saved account. */
@Component({
  selector: 'app-account-dialog',
  imports: [FormsModule, MatButtonModule, MatDialogModule, MatFormFieldModule, MatInputModule, MatSelectModule],
  template: `
    <h2 mat-dialog-title>{{ editing ? 'Edit account' : 'Add account' }}</h2>
    <form (ngSubmit)="save()">
      <mat-dialog-content class="fields">
        <mat-form-field>
          <mat-label>Name</mat-label>
          <input matInput name="name" [(ngModel)]="name" maxlength="100" required cdkFocusInitial />
        </mat-form-field>
        <mat-form-field>
          <mat-label>Type</mat-label>
          <mat-select name="type" [(ngModel)]="type">
            @for (t of types; track t.value) { <mat-option [value]="t.value">{{ t.label }}</mat-option> }
          </mat-select>
        </mat-form-field>
        @if (!editing) {
          <mat-form-field>
            <mat-label>Opening balance</mat-label>
            <input matInput name="opening" [(ngModel)]="opening" inputmode="decimal" placeholder="0.00" />
            <span matTextPrefix>$&nbsp;</span>
            <mat-hint>Negative for a credit card or loan that already has a balance owed.</mat-hint>
          </mat-form-field>
        }
        @if (error()) { <p class="error">{{ error() }}</p> }
      </mat-dialog-content>
      <mat-dialog-actions align="end">
        <button mat-button type="button" mat-dialog-close>Cancel</button>
        <button mat-flat-button type="submit" [disabled]="!name.trim() || saving()">
          {{ editing ? 'Save' : 'Add account' }}
        </button>
      </mat-dialog-actions>
    </form>
  `,
  styles: `
    .fields { display: flex; flex-direction: column; gap: 4px; min-width: 360px; }
    .error { color: var(--mat-sys-error); margin: 0; }
  `,
})
export class AccountDialog {
  private readonly api = inject(ApiService);
  private readonly ref = inject<MatDialogRef<AccountDialog, Account>>(MatDialogRef);
  private readonly data = inject<AccountDialogData>(MAT_DIALOG_DATA);

  readonly types = ACCOUNT_TYPES;
  readonly editing = !!this.data.account;
  name = this.data.account?.name ?? '';
  type: AccountType = this.data.account?.type ?? 'checking';
  opening = '';

  readonly saving = signal(false);
  readonly error = signal<string | null>(null);

  async save(): Promise<void> {
    if (!this.name.trim() || this.saving()) return;
    this.error.set(null);
    this.saving.set(true);
    try {
      const existing = this.data.account;
      let saved: Account;
      if (existing) {
        saved = await firstValueFrom(this.api.updateAccount(existing.id, { name: this.name.trim(), type: this.type }));
      } else {
        let openingBalanceCents = 0;
        if (this.opening.trim() !== '') {
          const parsed = parseDollars(this.opening);
          if (parsed === null) throw new Error('Opening balance is not a valid amount');
          openingBalanceCents = parsed;
        }
        saved = await firstValueFrom(
          this.api.createAccount({ name: this.name.trim(), type: this.type, openingBalanceCents })
        );
      }
      this.ref.close(saved);
    } catch (e) {
      this.error.set(errorMessage(e));
    } finally {
      this.saving.set(false);
    }
  }
}

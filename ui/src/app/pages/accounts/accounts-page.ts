import { Component, OnInit, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatDialog } from '@angular/material/dialog';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { AccountsStore } from '../../core/accounts.store';
import { ApiService } from '../../core/api.service';
import { errorMessage } from '../../core/api-error.interceptor';
import { ACCOUNT_TYPES, Account, AccountType } from '../../core/api.models';
import { formatCents } from '../../core/money';
import { UiService } from '../../core/ui.service';
import { AccountDialog, AccountDialogData } from './account-dialog';

/**
 * Accounts layout: a fixed panel listing the accounts on the left, and the
 * selected account's register (child route `:id`) on the right.
 */
@Component({
  selector: 'app-accounts-page',
  imports: [
    FormsModule,
    RouterLink,
    RouterLinkActive,
    RouterOutlet,
    MatButtonModule,
    MatCheckboxModule,
    MatIconModule,
    MatMenuModule,
  ],
  template: `
    <div class="accounts-layout">
      <aside class="panel">
        <div class="panel-header">
          <h2>Accounts</h2>
          <button mat-icon-button type="button" (click)="add()" aria-label="Add account" title="Add account">
            <mat-icon>add</mat-icon>
          </button>
        </div>

        <nav class="account-list">
          @for (a of store.accounts(); track a.id) {
            <div class="account-item" [class.dim]="a.isClosed">
              <a class="account-link" [routerLink]="['/accounts', a.id]" routerLinkActive="active">
                <span class="name">
                  {{ a.name }}
                  @if (a.isClosed) { <span class="tag">closed</span> }
                </span>
                <span class="meta">
                  <span class="muted">{{ typeLabel(a.type) }}</span>
                  <span class="num" [class.neg]="a.balanceCents < 0">{{ fmt(a.balanceCents) }}</span>
                </span>
              </a>
              <button mat-icon-button type="button" class="more" [matMenuTriggerFor]="menu"
                [attr.aria-label]="'Actions for ' + a.name">
                <mat-icon>more_vert</mat-icon>
              </button>
              <mat-menu #menu="matMenu">
                <button mat-menu-item type="button" (click)="edit(a)">
                  <mat-icon>edit</mat-icon><span>Edit</span>
                </button>
                @if (a.isClosed) {
                  <button mat-menu-item type="button" (click)="reopen(a)">
                    <mat-icon>lock_open</mat-icon><span>Reopen</span>
                  </button>
                } @else {
                  <button mat-menu-item type="button" (click)="close(a)">
                    <mat-icon class="danger">block</mat-icon><span>Close</span>
                  </button>
                }
              </mat-menu>
            </div>
          } @empty {
            @if (store.loaded()) { <p class="muted empty">No accounts yet. Use + to add one.</p> }
          }
        </nav>

        <div class="panel-footer">
          <mat-checkbox [ngModel]="store.includeClosed()" (ngModelChange)="store.setIncludeClosed($event)">
            Show closed
          </mat-checkbox>
        </div>
      </aside>

      <section class="register">
        <router-outlet />
      </section>
    </div>
  `,
  styles: `
    .accounts-layout {
      display: grid;
      grid-template-columns: 280px minmax(0, 1fr);
      gap: 24px;
      align-items: start;
    }
    /* Stays in view while the page scrolls; 64px toolbar + 24px page padding. */
    .panel {
      position: sticky;
      top: 88px;
      max-height: calc(100vh - 112px);
      display: flex;
      flex-direction: column;
      border: 1px solid var(--mat-sys-outline-variant, #ccc);
      border-radius: 8px;
      background: var(--mat-sys-surface);
      overflow: hidden;
    }
    .panel-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 4px 4px 4px 16px;
      background-color: var(--table-header-background);
    }
    .panel-header h2 { margin: 0; font: var(--mat-sys-title-medium); }
    .account-list { flex: 1; overflow-y: auto; padding: 4px 0; }
    .account-item { display: flex; align-items: center; }
    .account-item.dim { opacity: 0.6; }
    .account-link {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      padding: 8px 4px 8px 16px;
      color: inherit;
      text-decoration: none;
      border-left: 3px solid transparent;
    }
    .account-link:hover { background: color-mix(in srgb, currentColor 6%, transparent); }
    .account-link.active {
      border-left-color: var(--mat-sys-primary);
      background: color-mix(in srgb, var(--mat-sys-primary) 12%, transparent);
      font-weight: 500;
    }
    .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .meta { display: flex; justify-content: space-between; gap: 8px; font: var(--mat-sys-body-small); }
    .more { flex: none; }
    .empty { padding: 8px 16px; }
    .panel-footer { padding: 4px 8px; border-top: 1px solid var(--mat-sys-outline-variant, #ccc); }
    section {
    border: 1px solid var(--border-color);
    border-radius: 8px;
    }
  `,
})
export class AccountsPage implements OnInit {
  readonly store = inject(AccountsStore);
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);
  private readonly dialog = inject(MatDialog);
  private readonly router = inject(Router);

  readonly fmt = formatCents;

  ngOnInit(): void {
    void this.store.load();
  }

  typeLabel(type: AccountType): string {
    return ACCOUNT_TYPES.find((t) => t.value === type)?.label ?? type;
  }

  async add(): Promise<void> {
    const created = await this.openDialog({});
    if (!created) return;
    this.ui.ok(`Added "${created.name}".`);
    await this.store.load();
    void this.router.navigate(['/accounts', created.id]);
  }

  async edit(a: Account): Promise<void> {
    if (await this.openDialog({ account: a })) await this.store.load();
  }

  async close(a: Account): Promise<void> {
    await this.act(async () => {
      await firstValueFrom(this.api.closeAccount(a.id));
      return `"${a.name}" closed.`;
    });
    // A hidden closed account can't stay selected.
    if (!this.store.includeClosed() && this.router.url.split(/[?#]/)[0] === `/accounts/${a.id}`) {
      void this.router.navigate(['/accounts']);
    }
  }

  reopen(a: Account): Promise<void> {
    return this.act(async () => {
      await firstValueFrom(this.api.reopenAccount(a.id));
      return `"${a.name}" reopened.`;
    });
  }

  private openDialog(data: AccountDialogData): Promise<Account | undefined> {
    const ref = this.dialog.open<AccountDialog, AccountDialogData, Account>(AccountDialog, { data });
    return firstValueFrom(ref.afterClosed());
  }

  private async act(fn: () => Promise<string>): Promise<void> {
    try {
      this.ui.ok(await fn());
      await this.store.load();
    } catch (e) {
      this.ui.error(errorMessage(e));
    }
  }
}

/** Shown on the right when no account is selected. */
@Component({
  selector: 'app-accounts-home',
  template: `<p class="muted">Select an account on the left to see its register.</p>`,
  styles: `p {     
    padding: 8px;
    font-weight: 500;
  }`
})
export class AccountsHome {}

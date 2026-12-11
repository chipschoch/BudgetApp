import { Injectable, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ApiService } from './api.service';
import { errorMessage } from './api-error.interceptor';
import { Account } from './api.models';
import { UiService } from './ui.service';

/**
 * The account list shared by the accounts panel and the register, so balances
 * and names stay in step after a transaction or account change.
 */
@Injectable({ providedIn: 'root' })
export class AccountsStore {
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);

  readonly accounts = signal<Account[]>([]);
  readonly includeClosed = signal(false);
  readonly loaded = signal(false);

  async load(): Promise<void> {
    try {
      this.accounts.set(await firstValueFrom(this.api.getAccounts(this.includeClosed())));
    } catch (e) {
      this.ui.error(errorMessage(e));
    } finally {
      this.loaded.set(true);
    }
  }

  setIncludeClosed(value: boolean): void {
    this.includeClosed.set(value);
    void this.load();
  }
}

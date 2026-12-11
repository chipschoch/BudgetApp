import { Component, OnInit, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatSelectModule } from '@angular/material/select';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { errorMessage } from '../../core/api-error.interceptor';
import { Account } from '../../core/api.models';
import { UiService } from '../../core/ui.service';
import { AddTransaction } from '../../shared/add-transaction';

@Component({
  selector: 'app-new-transaction-page',
  imports: [FormsModule, RouterLink, MatButtonModule, MatCardModule, MatFormFieldModule, MatSelectModule, AddTransaction],
  template: `
    <div class="page-header">
      <h1>Add transaction</h1>
    </div>

    @if (loaded()) {
      @if (accounts().length === 0) {
        <mat-card appearance="outlined">
          <mat-card-content>
            <p>You need an account before you can add transactions.</p>
            <a mat-flat-button routerLink="/accounts">Create an account</a>
          </mat-card-content>
        </mat-card>
      } @else {
        <mat-card appearance="outlined">
          <mat-card-content>
            <div class="spaced">
              <mat-form-field subscriptSizing="dynamic">
                <mat-label>Account</mat-label>
                <mat-select [ngModel]="accountId()" (ngModelChange)="accountId.set($event)">
                  @for (a of accounts(); track a.id) { <mat-option [value]="a.id">{{ a.name }}</mat-option> }
                </mat-select>
              </mat-form-field>
              @if (accountId(); as id) {
                <a [routerLink]="['/accounts', id]">View this account's register</a>
              }
            </div>
          </mat-card-content>
        </mat-card>

        @if (accountId(); as id) {
          <app-add-transaction [accountId]="id" />
        }
      }
    }
  `,
})
export class NewTransactionPage implements OnInit {
  private readonly api = inject(ApiService);
  private readonly route = inject(ActivatedRoute);
  private readonly ui = inject(UiService);

  readonly accounts = signal<Account[]>([]);
  readonly accountId = signal<number | null>(null);
  readonly loaded = signal(false);

  /** Account id from ?account=, used to preselect. */
  private preselect: number | null = null;

  constructor() {
    this.route.queryParamMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      const raw = params.get('account');
      this.preselect = raw ? Number(raw) : null;
      this.applyPreselect();
    });
  }

  ngOnInit(): void {
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      this.accounts.set(await firstValueFrom(this.api.getAccounts(false)));
      this.applyPreselect();
    } catch (e) {
      this.ui.error(errorMessage(e));
    } finally {
      this.loaded.set(true);
    }
  }

  /** Pick the account from the URL if it exists, otherwise keep or choose the first. */
  private applyPreselect(): void {
    const list = this.accounts();
    if (list.length === 0) return;
    const wanted = list.find((a) => a.id === this.preselect);
    const current = list.find((a) => a.id === this.accountId());
    this.accountId.set((wanted ?? current ?? list[0])!.id);
  }
}

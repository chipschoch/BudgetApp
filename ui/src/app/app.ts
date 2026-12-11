import { Component } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatToolbarModule } from '@angular/material/toolbar';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, MatToolbarModule, MatButtonModule, MatIconModule],
  template: `
    <mat-toolbar class="topbar">
      <span class="brand">Envelope Budget</span>
      <nav>
        <a mat-button routerLink="/budget" routerLinkActive="active-link">Budget</a>
        <a mat-button routerLink="/accounts" routerLinkActive="active-link">Accounts</a>
        <a mat-button routerLink="/categories" routerLinkActive="active-link">Categories</a>
      </nav>
      <span class="spacer"></span>
      <a mat-flat-button routerLink="/transactions/new">
        <mat-icon>add</mat-icon>
        Add transaction
      </a>
    </mat-toolbar>
    <main class="content">
      <router-outlet />
    </main>
  `,
})
export class App {}

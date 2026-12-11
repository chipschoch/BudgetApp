import { Routes } from '@angular/router';

export const routes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: 'budget' },
  {
    path: 'budget',
    loadComponent: () => import('./pages/budget/budget-page').then((m) => m.BudgetPage),
  },
  {
    path: 'budget/:month/plan',
    loadComponent: () => import('./pages/plan/plan-editor-page').then((m) => m.PlanEditorPage),
  },
  {
    path: 'accounts',
    loadComponent: () => import('./pages/accounts/accounts-page').then((m) => m.AccountsPage),
  },
  {
    path: 'accounts/:id',
    loadComponent: () => import('./pages/register/register-page').then((m) => m.RegisterPage),
  },
  {
    path: 'categories',
    loadComponent: () => import('./pages/categories/categories-page').then((m) => m.CategoriesPage),
  },
  {
    path: 'transactions/new',
    loadComponent: () =>
      import('./pages/transactions/new-transaction-page').then((m) => m.NewTransactionPage),
  },
  { path: '**', redirectTo: 'budget' },
];

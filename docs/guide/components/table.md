---
title: Table
description: Render sortable, filterable, server- and client-driven data tables in STX.
---

# Table

Render data tables directly from Stacks ORM queries using STX templates and `ts-css` utility classes.

## Server-Rendered Table

```html
<script server>
const users = await User.orderByDesc('created_at').limit(25).get()
</script>

<div class="overflow-x-auto rounded-xl border border-neutral-200 dark:border-neutral-800">
  <table class="w-full text-left text-sm">
    <thead class="bg-neutral-50 text-xs uppercase text-neutral-500 dark:bg-neutral-900">
      <tr>
        <th class="px-4 py-3">Name</th>
        <th class="px-4 py-3">Email</th>
        <th class="px-4 py-3">Created</th>
      </tr>
    </thead>
    <tbody class="divide-y divide-neutral-200 dark:divide-neutral-800">
      @foreach (users as user)
        <tr class="hover:bg-neutral-50 dark:hover:bg-neutral-900/50">
          <td class="px-4 py-3 font-medium">{{ user.name }}</td>
          <td class="px-4 py-3 text-neutral-600 dark:text-neutral-400">{{ user.email }}</td>
          <td class="px-4 py-3 text-neutral-500">{{ user.created_at }}</td>
        </tr>
      @endforeach
    </tbody>
  </table>
</div>
```

## Model Views in the Dashboard

Every model in `app/Models/` automatically gets a searchable, paginated table view inside the built-in admin dashboard (`./buddy dev:dashboard`).

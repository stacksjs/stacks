---
title: Suspense
description: Render loading, error, and ready states for async data in STX templates.
---

# Suspense

Handle asynchronous data in STX either directly on the server in `<script server>` (no loading flicker on first paint) or interactively on the client with `useAsyncData` / `useQuery`.

## Server-Rendered Async Data (Recommended)

Top-level `await` works inside `<script server>`, so the page arrives rendered:

```html
<script server>
const posts = await Post.where('status', 'published').orderByDesc('created_at').get()
</script>

<section>
  @foreach (posts as post)
    <article>{{ post.title }}</article>
  @endforeach
</section>
```

## Client Loading & Error Fallbacks

For client-driven refreshes or interactive filters, use `useQuery` or `useAsyncData`:

```html
<script client>
const { data, loading, error, refresh } = useQuery('/api/posts')
</script>

@if (loading())
  <p class="text-sm text-neutral-500">Loading posts...</p>
@elseif (error())
  <p class="text-sm text-rose-600">Could not load posts.</p>
@else
  @foreach (data() as post)
    <article>{{ post.title }}</article>
  @endforeach
@endif
```

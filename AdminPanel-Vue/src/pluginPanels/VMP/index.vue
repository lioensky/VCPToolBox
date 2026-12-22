<script setup lang="ts">
import { requestWithUi } from '@/api/requestWithUi'
import VmpProviders from './VmpProviders.vue'

type PageProps = InstanceType<typeof VmpProviders>['$props']
type LoadProviders = NonNullable<PageProps['loadProviders']>
type SubmitAction = NonNullable<PageProps['submit']>
type Snapshot = Awaited<ReturnType<LoadProviders>>
type Submission = Awaited<ReturnType<SubmitAction>>

const quiet = {
  showLoader: false,
  suppressErrorMessage: true
} as const

const loadProviders: LoadProviders = signal =>
  requestWithUi<Snapshot>({
    url: '/admin_api/vmp/providers',
    method: 'GET',
    auth: 'session',
    signal,
    timeoutMs: 12000,
    retry: { maxRetries: 0 }
  }, quiet)

const submit: SubmitAction = (id, body, signal) => {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(id)) {
    return Promise.reject(new Error('Invalid provider'))
  }
  return requestWithUi<Submission, Record<string, unknown>>({
    url: `/admin_api/vmp/providers/${encodeURIComponent(id)}/actions`,
    method: 'POST',
    auth: 'session',
    headers: { 'X-VMP-Admin': '1' },
    signal,
    body,
    timeoutMs: 12000,
    retry: { maxRetries: 0, allowNonIdempotent: false }
  }, quiet)
}
</script>

<template>
  <VmpProviders :load-providers="loadProviders" :submit="submit" />
</template>
import * as React from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { needsNewProxy, type AccountDto, type ReplaceProxiesResult } from '@workspace/shared/accounts'
import { pluralRu } from '@workspace/shared/settings'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@workspace/ui/components/alert-dialog'
import { Button } from '@workspace/ui/components/button'
import { toast } from '@workspace/ui/components/toast'
import { accountsQueryOptions } from '@/lib/accounts'
import { api, errorText } from '@/lib/api'
import { proxiesQueryOptions } from '@/lib/proxies'

const ACCOUNTS = ['аккаунт', 'аккаунта', 'аккаунтов'] as const

/** «Заменить нерабочие прокси»: every account whose proxy cannot carry it gets the least loaded working one. */
export function ReplaceProxiesButton({ accounts }: { accounts: AccountDto[] }) {
  const queryClient = useQueryClient()
  const [open, setOpen] = React.useState(false)
  const broken = accounts.filter(needsNewProxy).length

  const replace = useMutation({
    mutationFn: () => api<ReplaceProxiesResult>('/accounts/replace-proxies', { method: 'POST' }),
    onSuccess: (r) => toast.add({ title: `Перенесено ${r.moved} ${pluralRu(r.moved, ACCOUNTS)} на ${r.proxies} прокси` }),
    onError: (err) => toast.add({ title: 'Не удалось заменить прокси', description: errorText(err) }),
    onSettled: async () => {
      setOpen(false)
      await queryClient.invalidateQueries({ queryKey: accountsQueryOptions.queryKey, exact: true })
      await queryClient.invalidateQueries({ queryKey: proxiesQueryOptions.queryKey })
    },
  })

  if (broken === 0) return null
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger render={<Button variant="outline" />}>Заменить нерабочие прокси ({broken})</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Заменить нерабочие прокси?</AlertDialogTitle>
          <AlertDialogDescription>
            {broken} {pluralRu(broken, ACCOUNTS)} на истёкших, мёртвых или отключённых прокси получат рабочие: каждый — наименее загруженный из пула.
            Аккаунты на рабочих прокси не трогаются. Перенесённые переподключатся через новые прокси.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Отмена</AlertDialogCancel>
          <AlertDialogAction disabled={replace.isPending} onClick={() => replace.mutate()}>
            Заменить
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

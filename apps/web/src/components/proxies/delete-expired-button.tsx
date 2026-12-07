import * as React from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { DeleteExpiredProxiesResult, ProxyDto } from '@workspace/shared/proxies'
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
import { api, errorText } from '@/lib/api'
import { proxiesQueryOptions } from '@/lib/proxies'

const EXPIRED = ['истёкший прокси', 'истёкших прокси', 'истёкших прокси'] as const

/** «Удалить истёкшие»: expired proxies that no account uses leave the pool. */
export function DeleteExpiredButton({ proxies }: { proxies: ProxyDto[] }) {
  const queryClient = useQueryClient()
  const [open, setOpen] = React.useState(false)
  const free = proxies.filter((p) => p.status === 'expired' && p.accounts.length === 0).length

  const remove = useMutation({
    mutationFn: () => api<DeleteExpiredProxiesResult>('/proxies/expired', { method: 'DELETE' }),
    onSuccess: (r) => toast.add({ title: `Удалено ${r.deleted} прокси` }),
    onError: (err) => toast.add({ title: 'Не удалось удалить прокси', description: errorText(err) }),
    onSettled: async () => {
      setOpen(false)
      await queryClient.invalidateQueries({ queryKey: proxiesQueryOptions.queryKey })
    },
  })

  if (free === 0) return null
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger render={<Button variant="outline" />}>Удалить истёкшие ({free})</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Удалить истёкшие прокси?</AlertDialogTitle>
          <AlertDialogDescription>
            {free} {pluralRu(free, EXPIRED)} без аккаунтов исчезнут из пула. Истёкшие прокси с аккаунтами останутся — сначала замените их аккаунтам прокси.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Отмена</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate()}>
            Удалить
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

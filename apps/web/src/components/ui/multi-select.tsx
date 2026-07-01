import * as React from 'react'
import { Check, ChevronsUpDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'

// MULTI-SELECT — a compact trigger (icon + count summary + chevrons) that opens a
// searchable checklist popover. Built purely from shadcn Popover + Command + a
// checkbox indicator. The trigger shows "N noun" (e.g. "1 cupom" / "3 grupos");
// selecting toggles without closing the popover (pick several in a row).

export interface MultiSelectOption {
  value: string
  label: string
  icon?: React.ComponentType<{ className?: string }>
}

export function MultiSelect({
  options,
  value,
  onValueChange,
  placeholder = 'Selecionar…',
  searchPlaceholder = 'Buscar…',
  emptyText = 'Nada encontrado.',
  noun,
  icon: Icon,
  disabled,
  className,
}: {
  options: MultiSelectOption[]
  value: string[]
  onValueChange: (value: string[]) => void
  /** shown when nothing is selected. */
  placeholder?: string
  searchPlaceholder?: string
  emptyText?: string
  /** singular/plural noun for the count summary, e.g. { one: 'cupom', many: 'cupons' }. */
  noun?: { one: string; many: string }
  icon?: React.ComponentType<{ className?: string }>
  disabled?: boolean
  className?: string
}) {
  const selected = React.useMemo(() => new Set(value), [value])
  const count = value.length
  const summary =
    count === 0
      ? placeholder
      : noun
        ? `${count} ${count === 1 ? noun.one : noun.many}`
        : `${count} selecionado${count === 1 ? '' : 's'}`

  const toggle = (v: string) => {
    const next = new Set(selected)
    if (next.has(v)) next.delete(v)
    else next.add(v)
    onValueChange([...next])
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type='button'
          variant='outline'
          role='combobox'
          disabled={disabled}
          className={cn(
            'h-9 w-auto justify-between gap-2 font-normal',
            count === 0 && 'text-muted-foreground',
            className
          )}
        >
          <span className='flex items-center gap-2 truncate'>
            {Icon ? (
              <Icon className='size-4 shrink-0 text-muted-foreground' />
            ) : null}
            <span className='truncate'>{summary}</span>
          </span>
          <ChevronsUpDown className='size-4 shrink-0 opacity-50' />
        </Button>
      </PopoverTrigger>
      <PopoverContent className='w-72 p-0' align='start'>
        <Command>
          <CommandInput placeholder={searchPlaceholder} />
          <CommandList>
            <CommandEmpty>{emptyText}</CommandEmpty>
            <CommandGroup>
              {options.map((o) => {
                const isSelected = selected.has(o.value)
                return (
                  <CommandItem
                    key={o.value}
                    // unique value + label keyword: dedupes cmdk identity (dup labels)
                    // while keeping search-by-name working.
                    value={o.value}
                    keywords={[o.label]}
                    onSelect={() => toggle(o.value)}
                  >
                    <div
                      className={cn(
                        'flex size-4 shrink-0 items-center justify-center rounded-sm border border-primary',
                        isSelected
                          ? 'bg-primary text-primary-foreground'
                          : 'opacity-50 [&_svg]:invisible'
                      )}
                    >
                      <Check className='size-3.5' />
                    </div>
                    {o.icon ? (
                      <o.icon className='size-4 text-muted-foreground' />
                    ) : null}
                    <span className='truncate'>{o.label}</span>
                  </CommandItem>
                )
              })}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

import { ChevronDown, KeyRound, LogOut, Menu, MoreHorizontal, RefreshCw, Settings, Sparkles } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { buttonVariants } from '@/components/ui/button'
import { logout } from '@/lib/api'

// The shell's dropdown menus are loaded on first open (App lazy-imports this
// module), keeping @base-ui/react's menu/floating-ui code out of the entry
// chunk. Markup and classes match the previous eager menus exactly.

export interface NavMenuEntry {
  to: string
  label: string
}

export interface AccountMenuContentProps {
  showUpgrade: boolean
  showLocalCredentials: boolean
  upgradeLabel: string
  settingsLabel: string
  updatesLabel: string
  signOutLabel: string
  changeEmailLabel: string
  changePasswordLabel: string
  onUpgrade: () => void
  onOpenSettings: () => void
  onOpenUpdates: () => void
  onChangeEmail: () => void
  onChangePassword: () => void
}

export interface MenuControlProps {
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
}

const isDesktopApp = typeof window !== 'undefined'
  && (window as Window & { __LIBREPOOL_DESKTOP__?: boolean }).__LIBREPOOL_DESKTOP__ === true

function AccountMenuItems({
  showUpgrade,
  showLocalCredentials,
  upgradeLabel,
  settingsLabel,
  updatesLabel,
  signOutLabel,
  changeEmailLabel,
  changePasswordLabel,
  onUpgrade,
  onOpenSettings,
  onOpenUpdates,
  onChangeEmail,
  onChangePassword,
}: AccountMenuContentProps) {
  return (
    <>
      {showUpgrade && (
        <DropdownMenuItem onClick={onUpgrade}>
          <Sparkles />
          {upgradeLabel}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem onClick={onOpenSettings}>
        <Settings />
        {settingsLabel}
      </DropdownMenuItem>
      <DropdownMenuItem onClick={onOpenUpdates}>
        <RefreshCw />
        {updatesLabel}
      </DropdownMenuItem>
      {/* Desktop signs in with a hidden local account, so it has no credentials
          to change and no session to end. */}
      {!isDesktopApp && (
        <>
          <DropdownMenuSeparator />
          {showLocalCredentials && (
            <>
              <DropdownMenuItem onClick={onChangeEmail}>
                <span className="flex size-4 items-center justify-center font-serif text-xs font-bold">@</span>
                {changeEmailLabel}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={onChangePassword}>
                <KeyRound />
                {changePasswordLabel}
              </DropdownMenuItem>
            </>
          )}
          <DropdownMenuItem onClick={() => logout()}>
            <LogOut />
            {signOutLabel}
          </DropdownMenuItem>
        </>
      )}
    </>
  )
}

export function SectionMenu({
  ariaLabel,
  items,
  onNavigate,
  defaultOpen,
  onOpenChange,
}: MenuControlProps & {
  ariaLabel: string
  items: NavMenuEntry[]
  onNavigate: (to: string) => void
}) {
  return (
    <DropdownMenu defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        aria-label={ariaLabel}
        className="rounded-md p-1 text-muted-foreground transition-colors hover:text-foreground"
      >
        <ChevronDown className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-44">
        {items.map((entry) => (
          <DropdownMenuItem key={entry.to} onClick={() => onNavigate(entry.to)}>
            {entry.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function AccountMenu({
  ariaLabel,
  account,
  defaultOpen,
  onOpenChange,
}: MenuControlProps & {
  ariaLabel: string
  account: AccountMenuContentProps
}) {
  return (
    <DropdownMenu defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        className={buttonVariants({ variant: 'ghost', size: 'icon' })}
        aria-label={ariaLabel}
      >
        <MoreHorizontal />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <AccountMenuItems {...account} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export interface MobileNavEntry {
  to: string
  label: string
  active: boolean
  items?: NavMenuEntry[]
}

export function MobileMenu({
  ariaLabel,
  entries,
  account,
  onNavigate,
  defaultOpen,
  onOpenChange,
}: MenuControlProps & {
  ariaLabel: string
  entries: MobileNavEntry[]
  account: AccountMenuContentProps
  onNavigate: (to: string) => void
}) {
  return (
    <DropdownMenu defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        className={buttonVariants({ variant: 'ghost', size: 'icon' })}
        aria-label={ariaLabel}
      >
        <Menu />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuGroup>
          {entries.map((entry) => entry.items ? (
            <DropdownMenuSub key={entry.to}>
              <DropdownMenuSubTrigger
                className={entry.active ? 'bg-accent text-accent-foreground font-medium' : undefined}
              >
                {entry.label}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                {entry.items.map((sub) => (
                  <DropdownMenuItem key={sub.to} onClick={() => onNavigate(sub.to)}>
                    {sub.label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : (
            <DropdownMenuItem
              key={entry.to}
              onClick={() => onNavigate(entry.to)}
              className={entry.active ? 'bg-accent text-accent-foreground font-medium' : undefined}
            >
              {entry.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <AccountMenuItems {...account} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

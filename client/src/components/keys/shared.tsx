import { ExternalLink } from 'lucide-react'
import { useI18n } from '@/i18n'

// Small "Get API key" external link shown next to a provider (#137).
export function GetKeyLink({ url }: { url: string }) {
  const { t } = useI18n()
  if (!url) return null
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
    >
      {t('keys.getApiKey')}
      <ExternalLink className="size-3" />
    </a>
  )
}

export function SpecialistKeyHelp({ platform }: { platform: string }) {
  if (platform === 'cloudinary') return <p className="text-xs text-muted-foreground">
    Enable the free Image Generation add-on, then paste cloudinary://API_KEY:API_SECRET@CLOUD_NAME. Use a free environment without paid overages. 50 credits/month shared across image models.
  </p>
  if (platform === 'nyckel') return <p className="text-xs text-muted-foreground">
    Copy Text Sentiment Analyzer into your account, then paste clientId:clientSecret:functionId. Use an account without paid overages. 100 free calls/month shared. Only explicit sentiment requests are sent.
  </p>
  return null
}

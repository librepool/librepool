// Translations for the desktop's NATIVE chrome — the tray menu and the
// Control-Center popover. These live outside the React dashboard (the menu is
// built in the main process; the popover is a file:// page), so they can't read
// the dashboard's i18n. The active locale is mirrored from the dashboard via the
// `librepool:locale-changed` IPC (preload watches <html lang>) and persisted in
// config, exactly like the theme. Keep these keys in sync with the six locales
// shipped by the client (client/src/i18n/locales).

export const NATIVE_LOCALES = [
  'en',
  'zh-CN',
  'fr',
  'es',
  'pt-BR',
  'it',
] as const;
export type NativeLocale = (typeof NATIVE_LOCALES)[number];

// `navigator.language`-style value → closest supported locale (primary subtag).
export function normalizeLocale(raw: unknown): NativeLocale {
  const l = (typeof raw === 'string' ? raw : '').toLowerCase();
  if (l.startsWith('zh')) return 'zh-CN';
  if (l.startsWith('pt')) return 'pt-BR';
  if (l.startsWith('fr')) return 'fr';
  if (l.startsWith('es')) return 'es';
  if (l.startsWith('it')) return 'it';
  return 'en';
}

type Strings = Record<string, string>;

const STRINGS: Record<NativeLocale, Strings> = {
  en: {
    tooltip: 'LibrePool — local LLM router',
    runningOn: 'Running on {addr}',
    openDashboard: 'Open Dashboard',
    showCompactPanel: 'Show Compact Panel',
    lanAccess: 'Allow LAN access (0.0.0.0)',
    showInDock: 'Show in Dock',
    openLogs: 'Open Logs Folder',
    openBackups: 'Open Backups Folder',
    quitApp: 'Quit LibrePool',
    running: 'running',
    requestsToday: 'Requests today',
    tokensToday: 'Tokens today',
    lastModel: 'Last model',
    copyOpenAiUrl: 'Copy OpenAI URL',
    copyClaudeUrl: 'Copy Claude URL',
    openAiUrlHint: 'Base URL ending in /v1, for OpenAI-compatible clients',
    claudeUrlHint:
      'Base URL without /v1, for Claude Desktop, Claude Code and Anthropic SDKs',
    copyKey: 'Copy Key',
    copied: 'Copied ✓',
    startAtLogin: 'Start at login',
    quit: 'Quit',
    hoursAgo: '24h ago',
    now: 'now',
    peak: 'peak {n}/h',
    successSuffix: '{n}% success',
    checkForUpdates: 'Check for Updates…',
    restartToUpdateTray: 'Restart to Update (v{version})',
    upToDate: 'LibrePool v{version} is the latest version.',
    updateAvailable: 'LibrePool v{version} is available',
    updateAvailableDetail:
      'You have v{current}. The update downloads in the background; your data is backed up before it installs.',
    downloadUpdate: 'Download',
    releaseNotes: 'Release Notes',
    later: 'Later',
    updateFailed: 'Update failed',
    updateReadyTitle: 'LibrePool v{version} is ready to install',
    updateReadyBody:
      'Restart LibrePool to finish updating. It also installs the next time you quit.',
    updateReadyBodyRestartOnly:
      'To finish updating, use “Restart to Update”. Quitting alone does not install it.',
    restartToUpdate: 'Restart Now',
    lanAccessTitle: 'Allow LAN access',
    lanAccessMessage: 'Expose LibrePool to your local network?',
    lanAccessEnable: 'Enable LAN access',
    lanAccessCancel: 'Cancel',
    lanAccessWarning:
      'The server will bind to 0.0.0.0 so other devices (Tailscale, VMs, phones on your Wi-Fi) can reach it at http://<this-machine-ip>:{port}/v1 (OpenAI-style clients) or http://<this-machine-ip>:{port} (Claude / Anthropic clients, no /v1).\n\nThe API is protected only by your unified API key. Only do this on a network you trust. The app will restart to apply the change.',
    trayHiddenTitle: 'LibrePool has no menu-bar icon',
    trayHiddenMessage: 'macOS is not showing the LibrePool menu-bar icon.',
    trayHiddenDetail:
      'The app and its API are running normally, but the icon everything else hangs off is not being drawn, so there is nothing to click.\n\nTo bring it back: System Settings > Menu Bar, find LibrePool and set it to Allow. On a Mac with a notch, quitting a few other menu-bar apps can also free up the room it needs.\n\nUntil then, relaunching LibrePool from Finder opens the dashboard.',
    trayHiddenContinue: 'Continue in Background',
    startupFailedTitle: 'LibrePool failed to start',
  },
  'zh-CN': {
    tooltip: 'LibrePool — 本地 LLM 路由器',
    runningOn: '运行于 {addr}',
    openDashboard: '打开仪表板',
    showCompactPanel: '显示紧凑面板',
    lanAccess: '允许局域网访问 (0.0.0.0)',
    showInDock: '在程序坞中显示',
    openLogs: '打开日志文件夹',
    openBackups: '打开备份文件夹',
    quitApp: '退出 LibrePool',
    running: '运行中',
    requestsToday: '今日请求',
    tokensToday: '今日 token',
    lastModel: '上次模型',
    copyOpenAiUrl: '复制 OpenAI URL',
    copyClaudeUrl: '复制 Claude URL',
    openAiUrlHint: '以 /v1 结尾的基础 URL，用于 OpenAI 兼容客户端',
    claudeUrlHint:
      '不带 /v1 的基础 URL，用于 Claude Desktop、Claude Code 和 Anthropic SDK',
    copyKey: '复制密钥',
    copied: '已复制 ✓',
    startAtLogin: '登录时启动',
    quit: '退出',
    hoursAgo: '24 小时前',
    now: '现在',
    peak: '峰值 {n}/小时',
    successSuffix: '{n}% 成功',
    checkForUpdates: '检查更新…',
    restartToUpdateTray: '重启以更新 (v{version})',
    upToDate: 'LibrePool v{version} 已是最新版本。',
    updateAvailable: 'LibrePool v{version} 可用',
    updateAvailableDetail:
      '当前版本为 v{current}。更新会在后台下载，安装前会先备份你的数据。',
    downloadUpdate: '下载',
    releaseNotes: '更新说明',
    later: '稍后',
    updateFailed: '更新失败',
    updateReadyTitle: 'LibrePool v{version} 已可安装',
    updateReadyBody: '重启 LibrePool 以完成更新。下次退出时也会自动安装。',
    updateReadyBodyRestartOnly:
      '要完成更新，请使用“重启以更新”。仅退出应用不会安装更新。',
    restartToUpdate: '立即重启',
    lanAccessTitle: '允许局域网访问',
    lanAccessMessage: '将 LibrePool 暴露给本地网络？',
    lanAccessEnable: '启用局域网访问',
    lanAccessCancel: '取消',
    lanAccessWarning:
      '服务器将绑定到 0.0.0.0，其他设备（Tailscale、虚拟机、连接同一 Wi-Fi 的手机）可通过 http://<本机IP>:{port}/v1（OpenAI 风格客户端）或 http://<本机IP>:{port}（Claude / Anthropic 客户端，无需 /v1）访问。\n\nAPI 仅受你的统一 API 密钥保护。请仅在可信网络上开启。应用将重启以应用更改。',
    trayHiddenTitle: 'LibrePool 没有菜单栏图标',
    trayHiddenMessage: 'macOS 未显示 LibrePool 菜单栏图标。',
    trayHiddenDetail:
      '应用及其 API 运行正常，但作为所有操作入口的图标没有被绘制，因此没有可点击的内容。\n\n恢复方法：打开“系统设置 > 菜单栏”，找到 LibrePool 并设为“允许”。在带刘海的 Mac 上，退出几个其他菜单栏应用也能腾出所需空间。\n\n在此之前，从访达重新启动 LibrePool 可打开仪表板。',
    trayHiddenContinue: '在后台继续',
    startupFailedTitle: 'LibrePool 启动失败',
  },
  fr: {
    tooltip: 'LibrePool — routeur LLM local',
    runningOn: 'En cours sur {addr}',
    openDashboard: 'Ouvrir le tableau de bord',
    showCompactPanel: 'Afficher la fenêtre compacte',
    lanAccess: "Autoriser l'accès LAN (0.0.0.0)",
    showInDock: 'Afficher dans le Dock',
    openLogs: 'Ouvrir le dossier des journaux',
    openBackups: 'Ouvrir le dossier des sauvegardes',
    quitApp: 'Quitter LibrePool',
    running: 'en cours',
    requestsToday: "Requêtes aujourd'hui",
    tokensToday: "Tokens aujourd'hui",
    lastModel: 'Dernier modèle',
    copyOpenAiUrl: "Copier l'URL OpenAI",
    copyClaudeUrl: "Copier l'URL Claude",
    openAiUrlHint:
      'URL de base se terminant par /v1, pour les clients compatibles OpenAI',
    claudeUrlHint:
      'URL de base sans /v1, pour Claude Desktop, Claude Code et les SDK Anthropic',
    copyKey: 'Copier la clé',
    copied: 'Copié ✓',
    startAtLogin: "Lancer à l'ouverture de session",
    quit: 'Quitter',
    hoursAgo: 'il y a 24 h',
    now: 'maintenant',
    peak: 'pic {n}/h',
    successSuffix: '{n} % de réussite',
    checkForUpdates: 'Rechercher des mises à jour…',
    restartToUpdateTray: 'Redémarrer pour mettre à jour (v{version})',
    upToDate: 'LibrePool v{version} est la dernière version.',
    updateAvailable: 'LibrePool v{version} est disponible',
    updateAvailableDetail:
      'Vous avez la v{current}. La mise à jour se télécharge en arrière-plan ; vos données sont sauvegardées avant l’installation.',
    downloadUpdate: 'Télécharger',
    releaseNotes: 'Notes de version',
    later: 'Plus tard',
    updateFailed: 'Échec de la mise à jour',
    updateReadyTitle: 'LibrePool v{version} est prête à être installée',
    updateReadyBody:
      'Redémarrez LibrePool pour terminer la mise à jour. Elle s’installe aussi à la prochaine fermeture.',
    updateReadyBodyRestartOnly:
      'Pour terminer la mise à jour, utilisez « Redémarrer pour mettre à jour ». Quitter l’application ne l’installe pas.',
    restartToUpdate: 'Redémarrer maintenant',
    lanAccessTitle: 'Autoriser l’accès LAN',
    lanAccessMessage: 'Exposer LibrePool à votre réseau local ?',
    lanAccessEnable: 'Activer l’accès LAN',
    lanAccessCancel: 'Annuler',
    lanAccessWarning:
      'Le serveur écoutera sur 0.0.0.0 afin que d’autres appareils (Tailscale, VM, téléphones sur votre Wi-Fi) puissent y accéder à http://<ip-de-cette-machine>:{port}/v1 (clients de style OpenAI) ou http://<ip-de-cette-machine>:{port} (clients Claude / Anthropic, sans /v1).\n\nL’API n’est protégée que par votre clé API unifiée. Ne faites cela que sur un réseau de confiance. L’application redémarrera pour appliquer la modification.',
    trayHiddenTitle: 'LibrePool n’a pas d’icône dans la barre des menus',
    trayHiddenMessage:
      'macOS n’affiche pas l’icône de LibrePool dans la barre des menus.',
    trayHiddenDetail:
      'L’application et son API fonctionnent normalement, mais l’icône qui sert de point d’accès à tout le reste n’est pas dessinée, il n’y a donc rien à cliquer.\n\nPour la faire revenir : Réglages Système > Barre des menus, trouvez LibrePool et réglez-la sur Autoriser. Sur un Mac avec encoche, quitter quelques autres applications de la barre des menus peut aussi libérer la place nécessaire.\n\nEn attendant, relancer LibrePool depuis le Finder ouvre le tableau de bord.',
    trayHiddenContinue: 'Continuer en arrière-plan',
    startupFailedTitle: 'Échec du démarrage de LibrePool',
  },
  es: {
    tooltip: 'LibrePool — enrutador LLM local',
    runningOn: 'En ejecución en {addr}',
    openDashboard: 'Abrir el panel',
    showCompactPanel: 'Mostrar ventana compacta',
    lanAccess: 'Permitir acceso LAN (0.0.0.0)',
    showInDock: 'Mostrar en el Dock',
    openLogs: 'Abrir la carpeta de registros',
    openBackups: 'Abrir la carpeta de copias de seguridad',
    quitApp: 'Salir de LibrePool',
    running: 'en ejecución',
    requestsToday: 'Solicitudes hoy',
    tokensToday: 'Tokens hoy',
    lastModel: 'Último modelo',
    copyOpenAiUrl: 'Copiar URL OpenAI',
    copyClaudeUrl: 'Copiar URL Claude',
    openAiUrlHint:
      'URL base terminada en /v1, para clientes compatibles con OpenAI',
    claudeUrlHint:
      'URL base sin /v1, para Claude Desktop, Claude Code y los SDK de Anthropic',
    copyKey: 'Copiar clave',
    copied: 'Copiado ✓',
    startAtLogin: 'Iniciar al arrancar sesión',
    quit: 'Salir',
    hoursAgo: 'hace 24 h',
    now: 'ahora',
    peak: 'pico {n}/h',
    successSuffix: '{n}% de aciertos',
    checkForUpdates: 'Buscar actualizaciones…',
    restartToUpdateTray: 'Reiniciar para actualizar (v{version})',
    upToDate: 'LibrePool v{version} es la versión más reciente.',
    updateAvailable: 'LibrePool v{version} está disponible',
    updateAvailableDetail:
      'Tienes la v{current}. La actualización se descarga en segundo plano y tus datos se respaldan antes de instalarla.',
    downloadUpdate: 'Descargar',
    releaseNotes: 'Notas de la versión',
    later: 'Más tarde',
    updateFailed: 'La actualización falló',
    updateReadyTitle: 'LibrePool v{version} está lista para instalarse',
    updateReadyBody:
      'Reinicia LibrePool para terminar de actualizar. También se instala la próxima vez que salgas.',
    updateReadyBodyRestartOnly:
      'Para terminar de actualizar, usa «Reiniciar para actualizar». Con solo salir no se instala.',
    restartToUpdate: 'Reiniciar ahora',
    lanAccessTitle: 'Permitir acceso LAN',
    lanAccessMessage: '¿Exponer LibrePool a tu red local?',
    lanAccessEnable: 'Activar acceso LAN',
    lanAccessCancel: 'Cancelar',
    lanAccessWarning:
      'El servidor se enlazará a 0.0.0.0 para que otros dispositivos (Tailscale, máquinas virtuales, teléfonos en tu Wi-Fi) puedan acceder en http://<ip-de-esta-máquina>:{port}/v1 (clientes estilo OpenAI) o http://<ip-de-esta-máquina>:{port} (clientes Claude / Anthropic, sin /v1).\n\nLa API solo está protegida por tu clave API unificada. Hazlo únicamente en una red de confianza. La aplicación se reiniciará para aplicar el cambio.',
    trayHiddenTitle: 'LibrePool no tiene icono en la barra de menús',
    trayHiddenMessage:
      'macOS no está mostrando el icono de LibrePool en la barra de menús.',
    trayHiddenDetail:
      'La aplicación y su API funcionan con normalidad, pero no se dibuja el icono del que depende todo lo demás, así que no hay nada que pulsar.\n\nPara recuperarlo: Ajustes del Sistema > Barra de menús, busca LibrePool y ponlo en Permitir. En un Mac con muesca, cerrar otras aplicaciones de la barra de menús también puede liberar el espacio necesario.\n\nMientras tanto, volver a abrir LibrePool desde Finder abre el panel.',
    trayHiddenContinue: 'Continuar en segundo plano',
    startupFailedTitle: 'LibrePool no pudo iniciarse',
  },
  'pt-BR': {
    tooltip: 'LibrePool — roteador LLM local',
    runningOn: 'Em execução em {addr}',
    openDashboard: 'Abrir o painel',
    showCompactPanel: 'Mostrar janela compacta',
    lanAccess: 'Permitir acesso LAN (0.0.0.0)',
    showInDock: 'Mostrar no Dock',
    openLogs: 'Abrir a pasta de logs',
    openBackups: 'Abrir a pasta de backups',
    quitApp: 'Sair do LibrePool',
    running: 'em execução',
    requestsToday: 'Solicitações hoje',
    tokensToday: 'Tokens hoje',
    lastModel: 'Último modelo',
    copyOpenAiUrl: 'Copiar URL OpenAI',
    copyClaudeUrl: 'Copiar URL Claude',
    openAiUrlHint:
      'URL base terminando em /v1, para clientes compatíveis com OpenAI',
    claudeUrlHint:
      'URL base sem /v1, para Claude Desktop, Claude Code e SDKs da Anthropic',
    copyKey: 'Copiar chave',
    copied: 'Copiado ✓',
    startAtLogin: 'Iniciar ao fazer login',
    quit: 'Sair',
    hoursAgo: '24 h atrás',
    now: 'agora',
    peak: 'pico {n}/h',
    successSuffix: '{n}% de sucesso',
    checkForUpdates: 'Verificar atualizações…',
    restartToUpdateTray: 'Reiniciar para atualizar (v{version})',
    upToDate: 'LibrePool v{version} é a versão mais recente.',
    updateAvailable: 'LibrePool v{version} está disponível',
    updateAvailableDetail:
      'Você tem a v{current}. A atualização é baixada em segundo plano e seus dados recebem backup antes da instalação.',
    downloadUpdate: 'Baixar',
    releaseNotes: 'Notas da versão',
    later: 'Mais tarde',
    updateFailed: 'Falha na atualização',
    updateReadyTitle: 'LibrePool v{version} está pronto para instalar',
    updateReadyBody:
      'Reinicie o LibrePool para concluir a atualização. Ela também é instalada na próxima vez que você sair.',
    updateReadyBodyRestartOnly:
      'Para concluir a atualização, use “Reiniciar para atualizar”. Apenas sair não a instala.',
    restartToUpdate: 'Reiniciar agora',
    lanAccessTitle: 'Permitir acesso à LAN',
    lanAccessMessage: 'Expor o LibrePool à sua rede local?',
    lanAccessEnable: 'Ativar acesso à LAN',
    lanAccessCancel: 'Cancelar',
    lanAccessWarning:
      'O servidor será vinculado a 0.0.0.0 para que outros dispositivos (Tailscale, VMs, celulares no seu Wi-Fi) possam acessá-lo em http://<ip-desta-máquina>:{port}/v1 (clientes no estilo OpenAI) ou http://<ip-desta-máquina>:{port} (clientes Claude / Anthropic, sem /v1).\n\nA API é protegida apenas pela sua chave de API unificada. Faça isso somente em uma rede confiável. O aplicativo será reiniciado para aplicar a alteração.',
    trayHiddenTitle: 'O LibrePool não tem ícone na barra de menus',
    trayHiddenMessage:
      'O macOS não está exibindo o ícone do LibrePool na barra de menus.',
    trayHiddenDetail:
      'O aplicativo e sua API estão funcionando normalmente, mas o ícone do qual tudo depende não está sendo desenhado, então não há nada para clicar.\n\nPara trazê-lo de volta: Ajustes do Sistema > Barra de Menus, encontre o LibrePool e defina como Permitir. Em um Mac com entalhe, encerrar alguns outros aplicativos da barra de menus também pode liberar o espaço necessário.\n\nAté lá, reabrir o LibrePool pelo Finder abre o painel.',
    trayHiddenContinue: 'Continuar em segundo plano',
    startupFailedTitle: 'Falha ao iniciar o LibrePool',
  },
  it: {
    tooltip: 'LibrePool — router LLM locale',
    runningOn: 'In esecuzione su {addr}',
    openDashboard: 'Apri il pannello',
    showCompactPanel: 'Mostra finestra compatta',
    lanAccess: 'Consenti accesso LAN (0.0.0.0)',
    showInDock: 'Mostra nel Dock',
    openLogs: 'Apri la cartella dei log',
    openBackups: 'Apri la cartella dei backup',
    quitApp: 'Esci da LibrePool',
    running: 'in esecuzione',
    requestsToday: 'Richieste oggi',
    tokensToday: 'Token oggi',
    lastModel: 'Ultimo modello',
    copyOpenAiUrl: 'Copia URL OpenAI',
    copyClaudeUrl: 'Copia URL Claude',
    openAiUrlHint:
      'URL di base che termina con /v1, per i client compatibili con OpenAI',
    claudeUrlHint:
      'URL di base senza /v1, per Claude Desktop, Claude Code e gli SDK Anthropic',
    copyKey: 'Copia chiave',
    copied: 'Copiato ✓',
    startAtLogin: "Avvia all'accesso",
    quit: 'Esci',
    hoursAgo: '24 h fa',
    now: 'ora',
    peak: 'picco {n}/h',
    successSuffix: '{n}% di successo',
    checkForUpdates: 'Controlla aggiornamenti…',
    restartToUpdateTray: 'Riavvia per aggiornare (v{version})',
    upToDate: 'LibrePool v{version} è la versione più recente.',
    updateAvailable: 'LibrePool v{version} è disponibile',
    updateAvailableDetail:
      'Hai la v{current}. L’aggiornamento si scarica in background e i tuoi dati vengono salvati prima dell’installazione.',
    downloadUpdate: 'Scarica',
    releaseNotes: 'Note di rilascio',
    later: 'Più tardi',
    updateFailed: 'Aggiornamento non riuscito',
    updateReadyTitle: 'LibrePool v{version} è pronto per l’installazione',
    updateReadyBody:
      'Riavvia LibrePool per completare l’aggiornamento. Viene installato anche alla prossima chiusura.',
    updateReadyBodyRestartOnly:
      'Per completare l’aggiornamento, usa «Riavvia per aggiornare». La sola chiusura non lo installa.',
    restartToUpdate: 'Riavvia ora',
    lanAccessTitle: 'Consenti accesso LAN',
    lanAccessMessage: 'Esporre LibrePool alla rete locale?',
    lanAccessEnable: 'Abilita accesso LAN',
    lanAccessCancel: 'Annulla',
    lanAccessWarning:
      'Il server si collegherà a 0.0.0.0 così che altri dispositivi (Tailscale, VM, telefoni sulla tua Wi-Fi) possano raggiungerlo su http://<ip-di-questa-macchina>:{port}/v1 (client in stile OpenAI) o http://<ip-di-questa-macchina>:{port} (client Claude / Anthropic, senza /v1).\n\nL’API è protetta solo dalla tua chiave API unificata. Fallo solo su una rete fidata. L’app si riavvierà per applicare la modifica.',
    trayHiddenTitle: 'LibrePool non ha un’icona nella barra dei menu',
    trayHiddenMessage:
      'macOS non mostra l’icona di LibrePool nella barra dei menu.',
    trayHiddenDetail:
      'L’app e la sua API funzionano normalmente, ma l’icona da cui dipende tutto il resto non viene disegnata, quindi non c’è nulla da cliccare.\n\nPer ripristinarla: Impostazioni di Sistema > Barra dei menu, trova LibrePool e impostala su Consenti. Su un Mac con notch, chiudere alcune altre app nella barra dei menu può liberare lo spazio necessario.\n\nFino ad allora, riavviare LibrePool dal Finder apre il pannello.',
    trayHiddenContinue: 'Continua in background',
    startupFailedTitle: 'Avvio di LibrePool non riuscito',
  },
};

// Translate a native key, falling back to English then the key itself.
export function dt(
  locale: NativeLocale,
  key: string,
  vars?: Record<string, string | number>,
): string {
  const raw = STRINGS[locale]?.[key] ?? STRINGS.en[key] ?? key;
  if (!vars) return raw;
  return raw.replace(/\{(\w+)\}/g, (_, name) =>
    name in vars ? String(vars[name]) : `{${name}}`,
  );
}

// The full string bundle for one locale, sent to the popover in the snapshot so
// its file:// renderer (which has no access to this module) can label itself.
export function nativeStrings(locale: NativeLocale): Strings {
  return { ...STRINGS.en, ...STRINGS[locale] };
}

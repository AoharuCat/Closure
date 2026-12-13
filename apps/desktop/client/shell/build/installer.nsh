# Closure NSIS Assisted Installer & Uninstaller Customization
# - Zero EULA / license / copyright wizard page (Welcome -> Install Mode -> Directory -> Install -> Finish)
# - Custom Simplified Chinese (2052) & English (1033) copy via MUI2 page defines + customHeader LangStrings
# - Explicit user data safety guarantee on uninstallation (manuscripts, lore libraries & settings preserved)

!ifdef MUI_HEADERIMAGE_BITMAP
  !ifndef MUI_HEADERIMAGE_UNBITMAP
    !define MUI_HEADERIMAGE_UNBITMAP "${MUI_HEADERIMAGE_BITMAP}"
  !endif
!endif

!ifndef BUILD_UNINSTALLER
  !macro customWelcomePage
    !insertmacro skipPageIfUpdated
    !define MUI_WELCOMEPAGE_TITLE "$(closureWelcomeTitle)"
    !define MUI_WELCOMEPAGE_TEXT "$(closureWelcomeText)"
    !insertmacro MUI_PAGE_WELCOME
  !macroend

  !define MUI_DIRECTORYPAGE_TEXT_TOP "$(closureDirTextTop)"

  !define MUI_FINISHPAGE_TEXT_LARGE
  !define MUI_FINISHPAGE_TITLE "$(closureFinishTitle)"
  !define MUI_FINISHPAGE_TEXT "$(closureFinishText)"
  !define MUI_FINISHPAGE_RUN_TEXT "$(closureFinishRunText)"
!else
  !macro customUnWelcomePage
    !define MUI_WELCOMEPAGE_TITLE "$(closureUnWelcomeTitle)"
    !define MUI_WELCOMEPAGE_TEXT "$(closureUnWelcomeText)"
    !insertmacro MUI_UNPAGE_WELCOME
  !macroend

  !define MUI_FINISHPAGE_TITLE "$(closureUnFinishTitle)"
  !define MUI_FINISHPAGE_TEXT "$(closureUnFinishText)"
!endif

!macro customHeader
  !ifndef BUILD_UNINSTALLER
    !ifdef LANG_SIMPCHINESE
      LangString closureWelcomeTitle ${LANG_SIMPCHINESE} "欢迎安装 Closure"
      LangString closureWelcomeText ${LANG_SIMPCHINESE} "本向导将引导您完成 Closure 桌面创作环境的安装。$\r$\n$\r$\n• 支持自由选择任意磁盘盘符与安装位置$\r$\n• 您的作品手稿、本地设定库与个人配置均独立安全存储，升级或重装不会影响已有创作$\r$\n$\r$\n单击“下一步”继续。"
      LangString closureDirTextTop ${LANG_SIMPCHINESE} "请选择 Closure 程序本体的安装位置（可自由更改盘符与文件夹）。您的作品手稿与个人配置独立保存，不受安装目录影响。$\r$\n$\r$\n单击“安装”开始安装。"
      LangString closureFinishTitle ${LANG_SIMPCHINESE} "Closure 安装完成"
      LangString closureFinishText ${LANG_SIMPCHINESE} "Closure 已成功安装至您的电脑。$\r$\n$\r$\n您的作品手稿、本地设定库与个人配置始终保存在本地独立目录中，安全可控。$\r$\n$\r$\n单击“完成”退出安装向导。"
      LangString closureFinishRunText ${LANG_SIMPCHINESE} "立即启动 Closure(&R)"
    !endif
    !ifdef LANG_ENGLISH
      LangString closureWelcomeTitle ${LANG_ENGLISH} "Welcome to Closure Setup"
      LangString closureWelcomeText ${LANG_ENGLISH} "This wizard will guide you through installing Closure on your computer.$\r$\n$\r$\n• Freely choose any drive or installation folder$\r$\n• Your manuscripts, local lore libraries, and personal settings are stored independently and preserved across updates$\r$\n$\r$\nClick Next to continue."
      LangString closureDirTextTop ${LANG_ENGLISH} "Choose the folder where Closure will be installed. Your manuscripts and personal settings are stored separately and remain unaffected.$\r$\n$\r$\nClick Install to begin."
      LangString closureFinishTitle ${LANG_ENGLISH} "Closure Installation Complete"
      LangString closureFinishText ${LANG_ENGLISH} "Closure has been installed on your computer.$\r$\n$\r$\nYour manuscripts, local lore libraries, and personal settings stay safely in their independent local folders.$\r$\n$\r$\nClick Finish to close Setup."
      LangString closureFinishRunText ${LANG_ENGLISH} "Launch Closure now (&R)"
    !endif
  !else
    !ifdef LANG_SIMPCHINESE
      LangString closureUnWelcomeTitle ${LANG_SIMPCHINESE} "卸载 Closure"
      LangString closureUnWelcomeText ${LANG_SIMPCHINESE} "即将从您的电脑中移除 Closure。$\r$\n$\r$\n请放心：卸载仅移除 Closure 程序本体，您的作品手稿、本地设定库与个人配置均安全保留，不会被删除。$\r$\n$\r$\n继续前请确认 Closure 已关闭。单击“下一步”继续卸载。"
      LangString closureUnFinishTitle ${LANG_SIMPCHINESE} "Closure 卸载完成"
      LangString closureUnFinishText ${LANG_SIMPCHINESE} "Closure 程序本体已从您的电脑中移除。$\r$\n$\r$\n您的作品手稿、本地设定库与个人配置均安全保留，未被删除。$\r$\n$\r$\n单击“完成”退出向导。"
    !endif
    !ifdef LANG_ENGLISH
      LangString closureUnWelcomeTitle ${LANG_ENGLISH} "Uninstall Closure"
      LangString closureUnWelcomeText ${LANG_ENGLISH} "This wizard will remove Closure from your computer.$\r$\n$\r$\nUninstalling only removes the Closure application itself. Your manuscripts, local lore libraries, and personal settings are safely preserved and will not be deleted.$\r$\n$\r$\nPlease ensure Closure is closed before continuing. Click Next to proceed."
      LangString closureUnFinishTitle ${LANG_ENGLISH} "Closure Uninstalled"
      LangString closureUnFinishText ${LANG_ENGLISH} "The Closure application has been removed from your computer.$\r$\n$\r$\nYour manuscripts, local lore libraries, and personal settings remain safely preserved.$\r$\n$\r$\nClick Finish to close this wizard."
    !endif
  !endif
!macroend

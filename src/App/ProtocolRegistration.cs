using System;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AnimeAgg.App
{
    /// <summary>
    /// Регистрирует ссылки animeagg:// в текущем профиле Windows.
    /// Администратор не нужен: пишем в HKCU.
    /// </summary>
    internal static class ProtocolRegistration
    {
        public static void Register(string scheme)
        {
            if (string.IsNullOrWhiteSpace(scheme))
            {
                return;
            }

            try
            {
                var executable = Application.ExecutablePath;

                using (var key = Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + scheme))
                {
                    if (key == null)
                    {
                        return;
                    }

                    key.SetValue(string.Empty, "URL:AnimeAgg share link");
                    key.SetValue("URL Protocol", string.Empty);

                    using (var icon = key.CreateSubKey("DefaultIcon"))
                    {
                        icon?.SetValue(string.Empty, "\"" + executable + "\",0");
                    }

                    using (var command = key.CreateSubKey(@"shell\open\command"))
                    {
                        command?.SetValue(string.Empty, "\"" + executable + "\" \"%1\"");
                    }
                }
            }
            catch
            {
                // нет доступа к реестру — приложение продолжает работать
            }
        }
    }
}

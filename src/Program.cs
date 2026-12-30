using System;
using System.Threading;
using System.Windows.Forms;
using AnimeAgg.App;

namespace AnimeAgg
{
    internal static class Program
    {
        private static Mutex _instanceMutex;

        [STAThread]
        private static void Main(string[] args)
        {
            if (args != null && args.Length > 0 && string.Equals(args[0], "--selftest", StringComparison.OrdinalIgnoreCase))
            {
                var exitCode = SelfTest.RunAsync(args).GetAwaiter().GetResult();
                Environment.Exit(exitCode);
                return;
            }

            if (args != null && args.Length > 1 && string.Equals(args[0], "--probe", StringComparison.OrdinalIgnoreCase))
            {
                var exitCode = Probe.RunAsync(args).GetAwaiter().GetResult();
                Environment.Exit(exitCode);
                return;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            if (args != null && args.Length > 1 && string.Equals(args[0], "--screenshot", StringComparison.OrdinalIgnoreCase))
            {
                Application.Run(new MainForm
                {
                    CapturePath = args[1],
                    StartHash = args.Length > 2 ? args[2] : null,
                    CaptureScript = args.Length > 3 ? args[3] : null,
                    CaptureDelayMs = args.Length > 4 && int.TryParse(args[4], out var delay) ? delay : 0
                });
                return;
            }

            if (args != null && args.Length > 1 && string.Equals(args[0], "--watch", StringComparison.OrdinalIgnoreCase))
            {
                Application.Run(new MainForm { StartHash = args[1] });
                return;
            }

            // Клик по ссылке animeagg://open/... при уже запущенном приложении:
            // передаём токен открытому окну и выходим.
            var linkToken = ShareLink.FindToken(args);
            if (!string.IsNullOrEmpty(linkToken))
            {
                if (!SingleInstance.TryAcquire(out var linkMutex))
                {
                    SingleInstance.Send("link:" + linkToken);
                    return;
                }

                _instanceMutex = linkMutex;
                Application.Run(new MainForm { StartHash = ShareLink.Hash(linkToken) });
                return;
            }

            // Обычный запуск: второй экземпляр просто показывает открытое окно,
            // чтобы входящие ссылки всегда попадали в него.
            if (!SingleInstance.TryAcquire(out var instanceMutex))
            {
                SingleInstance.Send("show");
                return;
            }

            _instanceMutex = instanceMutex;
            Application.Run(new MainForm());
        }
    }
}

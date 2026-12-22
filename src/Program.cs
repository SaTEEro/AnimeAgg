using System;
using System.Windows.Forms;
using AnimeAgg.App;

namespace AnimeAgg
{
    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            if (args != null && args.Length > 0 && string.Equals(args[0], "--selftest", StringComparison.OrdinalIgnoreCase))
            {
                var exitCode = SelfTest.RunAsync(args).GetAwaiter().GetResult();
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

            Application.Run(new MainForm());
        }
    }
}

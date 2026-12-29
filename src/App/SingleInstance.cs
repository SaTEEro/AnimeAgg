using System;
using System.IO;
using System.IO.Pipes;
using System.Threading;

namespace AnimeAgg.App
{
    /// <summary>
    /// Один экземпляр приложения: второй запуск (в т.ч. клик по ссылке)
    /// передаёт сообщение уже открытому окну и завершается.
    /// </summary>
    internal static class SingleInstance
    {
        private const string MutexName = @"Local\AnimeAgg.SingleInstance";
        private const string PipeName = "AnimeAgg.SingleInstance";

        public static bool TryAcquire(out Mutex mutex)
        {
            var created = false;
            mutex = new Mutex(true, MutexName, out created);

            if (!created)
            {
                mutex.Dispose();
                mutex = null;
            }

            return created;
        }

        public static void Send(string message)
        {
            for (var attempt = 0; attempt < 3; attempt++)
            {
                try
                {
                    using (var client = new NamedPipeClientStream(
                        ".",
                        PipeName,
                        PipeDirection.Out,
                        PipeOptions.None))
                    {
                        client.Connect(900);
                        using (var writer = new StreamWriter(client))
                        {
                            writer.WriteLine(message ?? string.Empty);
                            writer.Flush();
                        }
                    }

                    return;
                }
                catch
                {
                    if (attempt < 2)
                    {
                        Thread.Sleep(150);
                    }
                }
            }
        }

        public static void StartServer(Action<string> handler)
        {
            if (handler == null)
            {
                return;
            }

            var thread = new Thread(() =>
            {
                while (true)
                {
                    try
                    {
                        using (var server = new NamedPipeServerStream(
                            PipeName,
                            PipeDirection.In,
                            1,
                            PipeTransmissionMode.Byte,
                            PipeOptions.None))
                        {
                            server.WaitForConnection();
                            using (var reader = new StreamReader(server))
                            {
                                handler(reader.ReadLine() ?? string.Empty);
                            }
                        }
                    }
                    catch
                    {
                        // сервер перезапускается для следующего сообщения
                        Thread.Sleep(400);
                    }
                }
            })
            {
                IsBackground = true,
                Name = "AnimeAgg single instance"
            };

            thread.Start();
        }
    }
}

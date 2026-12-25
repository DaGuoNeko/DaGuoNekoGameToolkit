// 只模拟游戏侧接口。记录发给本窗口的键消息，不执行收到的脚本。
using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
class FixtureGame : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override void WndProc(ref Message m) {
        if (m.Msg == 0x100 && m.WParam.ToInt32() == 87) File.WriteAllText("key.txt", "w");
        base.WndProc(ref m);
    }
    static byte[] Read(Stream s, int n) {
        var result = new byte[n];
        for (int i=0; i<n;) {
            int count = s.Read(result,i,n-i);
            if (count==0) throw new EndOfStreamException();
            i+=count;
        }
        return result;
    }
    static void Bridge() {
        try {
            var json = new JavaScriptSerializer();
            int port = int.Parse(Environment.GetEnvironmentVariable("MCDEV_DEBUG_IPC_PORT"));
            using (var client = new TcpClient("127.0.0.1", port)) {
                var stream = client.GetStream();
                for (;;) {
                    var hdr = Read(stream, 6);
                    int length = hdr[2]<<24 | hdr[3]<<16 | hdr[4]<<8 | hdr[5];
                    if (length<0 || length>1024*1024) throw new InvalidDataException();
                    var data = Read(stream,length);
                    if (hdr[0]!=0 || hdr[1]!=100) continue;
                    var req = json.Deserialize<Dictionary<string,object>>(Encoding.UTF8.GetString(data));
                    string method = (string)req["method"];
                    object result = null;
                    if (method=="reload_scripts") {
                        result = new { updated = new string[] {"fixture.rules"}, failed = new object[0] };
                    } else if (method=="execute_code") {
                        string code = (string)((Dictionary<string,object>)req["params"])["code"];
                        bool turn = code.Contains("SetRot") && code.Contains("y + 90");
                        if (turn) File.WriteAllText("turn.txt", "90");
                        result = new { return_value = turn };
                    }
                    var body = Encoding.UTF8.GetBytes(json.Serialize(new { id = req["id"], ok = true, result }));
                    int n=body.Length;
                    stream.Write(new byte[]{0,101,(byte)(n>>24),(byte)(n>>16),(byte)(n>>8),(byte)n},0,6);
                    stream.Write(body,0,n);
                }
            }
        } catch (Exception ex) { File.WriteAllText("bridge-error.txt", ex.GetType().Name); }
    }
    [STAThread] static void Main() {
        var window = new FixtureGame { Width=760, Height=500, Text="Minecraft - DGN input fixture" };
        var worker = new Thread(Bridge) { IsBackground=true };
        window.Shown += (s,e) => worker.Start();
        var timer = new System.Windows.Forms.Timer { Interval=90000 };
        timer.Tick += (s,e) => window.Close();
        timer.Start();
        Application.Run(window);
    }
}

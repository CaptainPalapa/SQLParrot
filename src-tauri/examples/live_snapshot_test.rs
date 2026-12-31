// ABOUTME: Runs the desktop app's SQL Server code against a real server, on a throwaway database
// ABOUTME: Usage: set SQL_SERVER, SQL_PORT, SQL_USERNAME, SQL_PASSWORD, SNAPSHOT_PATH, then `cargo run --example live_snapshot_test`

use sql_parrot_lib::config::ConnectionProfile;
use sql_parrot_lib::db::SqlServerConnection;
use tiberius::{AuthMethod, Client, Config, EncryptionLevel};
use tokio::net::TcpStream;
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};

type Raw = Client<Compat<TcpStream>>;
type Res<T> = Result<T, Box<dyn std::error::Error>>;

fn env(key: &str, default: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| default.to_string())
}

async fn raw(p: &ConnectionProfile) -> Res<Raw> {
    let mut c = Config::new();
    c.host(&p.host);
    c.port(p.port);
    c.authentication(AuthMethod::sql_server(&p.username, &p.password));
    c.trust_cert();
    c.encryption(EncryptionLevel::Required);
    let tcp = TcpStream::connect(c.get_addr()).await?;
    Ok(Client::connect(c, tcp.compat_write()).await?)
}

async fn run(c: &mut Raw, q: &str) -> Res<Vec<tiberius::Row>> {
    Ok(c.simple_query(q).await?.into_first_result().await?)
}

fn check(label: &str, ok: bool) -> Res<()> {
    println!("{}  {}", if ok { "PASS" } else { "FAIL" }, label);
    if ok { Ok(()) } else { Err(format!("Check failed: {label}").into()) }
}

async fn others(c: &mut Raw, db: &str) -> Res<Vec<String>> {
    let q = format!(
        "SELECT CONCAT(name, '|', state_desc COLLATE DATABASE_DEFAULT, '|', user_access_desc COLLATE DATABASE_DEFAULT) FROM sys.databases WHERE name NOT LIKE '{}%' ORDER BY name",
        db.replace('_', "[_]")
    );
    Ok(run(c, &q).await?.iter().filter_map(|r| r.get::<&str, _>(0).map(String::from)).collect())
}

async fn scenario(p: &ConnectionProfile, admin: &mut Raw, db: &str) -> Res<()> {
    let snap = format!("{db}_snap");
    let mut app = SqlServerConnection::connect(p).await?;
    println!("{}", app.test_connection().await?.lines().next().unwrap_or(""));

    run(admin, &format!("CREATE DATABASE [{db}]")).await?;
    run(admin, &format!("CREATE TABLE [{db}].dbo.items (value NVARCHAR(50))")).await?;
    run(admin, &format!("INSERT INTO [{db}].dbo.items VALUES (N'original')")).await?;

    let found = app.get_databases().await?.into_iter().find(|d| d.name == db);
    check("database list includes the new database", found.is_some())?;

    app.create_snapshot(db, &snap, &p.snapshot_path).await?;
    check("snapshot exists", app.snapshot_exists(&snap).await?)?;
    let pair = (snap.clone(), db.to_string());
    check("snapshot is linked to its source", app.get_snapshots_with_source().await?.contains(&pair))?;

    run(admin, &format!("UPDATE [{db}].dbo.items SET value = N'unwanted'")).await?;
    app.restore_from_snapshot(db, &snap).await?;
    let rows = run(admin, &format!("SELECT value FROM [{db}].dbo.items")).await?;
    check("rollback restores the data", rows[0].get::<&str, _>(0) == Some("original"))?;
    check("database is online", app.get_database_state(db).await? == "ONLINE")?;
    let rows = run(admin, &format!("SELECT user_access_desc FROM sys.databases WHERE name = '{db}'")).await?;
    check("database is open to all users", rows[0].get::<&str, _>(0) == Some("MULTI_USER"))?;

    let missing = app.restore_from_snapshot(db, "sptest_does_not_exist").await;
    check("a failed rollback is reported as an error", missing.is_err())?;
    let dup = app.create_snapshot(db, db, &p.snapshot_path).await;
    check("a failed snapshot is reported as an error", dup.is_err())?;

    app.drop_snapshot(&snap).await?;
    check("snapshot can be dropped", !app.snapshot_exists(&snap).await?)
}

#[tokio::main]
async fn main() -> Res<()> {
    let p = ConnectionProfile {
        host: env("SQL_SERVER", "localhost"),
        port: env("SQL_PORT", "1433").parse()?,
        username: std::env::var("SQL_USERNAME")?,
        password: std::env::var("SQL_PASSWORD")?,
        snapshot_path: env("SNAPSHOT_PATH", "/var/opt/mssql/snapshots"),
        ..Default::default()
    };
    let db = format!("sptest_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    println!("Throwaway database: {db}");

    let mut admin = raw(&p).await?;
    let before = others(&mut admin, &db).await?;
    let result = scenario(&p, &mut admin, &db).await;

    // A fresh connection, in case the scenario left the first one unusable.
    let mut admin = raw(&p).await?;
    run(&mut admin, &format!("DROP DATABASE IF EXISTS [{db}_snap]")).await?;
    run(&mut admin, &format!("DROP DATABASE IF EXISTS [{db}]")).await?;
    let after = others(&mut admin, &db).await?;
    result?;
    check("every other database is unchanged", before == after)?;
    println!("All live checks passed.");
    Ok(())
}

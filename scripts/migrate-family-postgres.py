"""Offline import into an empty local PG database. Default is a rolled-back rehearsal."""
import argparse, datetime, os, pathlib, re, sqlite3, subprocess, sys
from datetime import timezone

def psql(sql):
    result = subprocess.run(['docker','exec','-i','gfa-local-postgres','psql','-XqAt','-v','ON_ERROR_STOP=1','-U','gfa','-d','family'],input=sql,text=True,capture_output=True)
    if result.returncode:
        # Never echo COPY data, credentials or constraint values.
        sys.exit(next((l[:160] for l in result.stderr.splitlines() if 'ERROR:' in l),'psql failed'))
    return result.stdout

def timestamp(v):
    if isinstance(v,(int,float)):
        dt=datetime.datetime.fromtimestamp(v/1000,timezone.utc)
    else:
        dt=datetime.datetime.fromisoformat(v.replace('Z','+00:00'))
    if dt.tzinfo: dt=dt.astimezone(timezone.utc).replace(tzinfo=None)
    return dt.isoformat(timespec='milliseconds')

def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--apply',action='store_true')
    args=ap.parse_args()
    os.umask(0o077)
    folder=pathlib.Path(os.environ.get('GFA_DATA_DIR',pathlib.Path.home()/'.config/gfa-local'))
    if args.apply:
        for name in ('server','worker'):
            if subprocess.check_output(['docker','inspect','-f','{{.State.Running}}','gfa-local-'+name],text=True).strip()!='false':
                sys.exit('Stop GFA server and worker before final copy')
    if psql("SELECT count(*) FROM pg_tables WHERE schemaname='public';").strip()!='0': sys.exit('Target must be empty')
    backup=folder/('family-before-postgres-'+datetime.datetime.now().strftime('%Y%m%d-%H%M%S')+'.db')
    source=sqlite3.connect((folder/'family.db').as_uri()+'?mode=ro',uri=True)
    db=sqlite3.connect(str(backup) if args.apply else ':memory:')
    source.backup(db)
    if db.execute('pragma integrity_check').fetchone()!=('ok',) or db.execute('pragma foreign_key_check').fetchone():sys.exit('Invalid source')
    ddl=(pathlib.Path(__file__).resolve().parents[1]/'prisma/postgres/baseline.sql').read_text()
    # Install foreign keys after loading. PostgreSQL validates all references on ADD.
    schema,foreign=ddl.split('-- AddForeignKey',1)
    sql=['BEGIN;',schema]
    total=tables=0
    for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != '_prisma_migrations'"):
        if not re.fullmatch(r'\w+',name) or f'CREATE TABLE "{name}"' not in schema:sys.exit('Unexpected table '+name)
        info=list(db.execute(f'pragma table_info("{name}")'))
        if name=='Subscription' and not db.execute('SELECT 1 FROM "Subscription" LIMIT 1').fetchone():
            info=[r for r in info if r[1]!='isTrial'] # legacy, unused in the local database
        cols=','.join('"'+r[1]+'"' for r in info)
        stage=f'"stage_{name}"'
        sql.extend([f'CREATE TEMP TABLE {stage} ON COMMIT DROP AS SELECT {cols} FROM "{name}" WITH NO DATA;',f'COPY {stage} FROM STDIN;'])
        n=0
        for row in db.execute(f'SELECT {cols} FROM "{name}"'):
            out=[]
            for value,field in zip(row,info):
                if value is None:out.append(r'\N');continue
                if field[2].upper()=='DATETIME':value=timestamp(value)
                out.append(str(value).replace('\\','\\\\').replace('\n','\\n').replace('\r','\\r').replace('\t','\\t'))
            sql.append('\t'.join(out));n+=1
        sql.extend([r'\.',f'INSERT INTO "{name}" ({cols}) SELECT * FROM {stage};',f'''DO $$ BEGIN IF (SELECT count(*) FROM "{name}") <> {n}
            OR EXISTS (SELECT * FROM {stage} EXCEPT ALL SELECT {cols} FROM "{name}")
            THEN RAISE EXCEPTION 'Mismatch {name}'; END IF; END $$;'''])
        total+=n;tables+=1
    sql.extend([foreign,'COMMIT;' if args.apply else 'ROLLBACK;'])
    psql('\n'.join(sql))
    print('Committed' if args.apply else 'Rehearsal rolled back',tables,'tables',total,'rows',backup if args.apply else '')
if __name__=='__main__':main()

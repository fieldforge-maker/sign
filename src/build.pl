# 실행: perl src/build.pl  ->  index.html
use strict; use FindBin; chdir $FindBin::Bin or die;
sub r { open my $f,'<:raw',$_[0] or die "$_[0]: $!"; local $/; my $s=<$f>; $s }
my $h=r('template.html');
my %m=(PDFJS=>'lib/pdf.min.js',PDFLIB=>'lib/pdf-lib.min.js',WORKER=>'lib/pdf.worker.min.js',APP=>'app.js');
for my $k (keys %m){ my $s=r($m{$k}); $s=~s{</(script)}{<\\/$1}gi; die if $s=~/<!--/;
  my $t="/*__${k}__*/"; my $i=index($h,$t); die $k if $i<0; substr($h,$i,length $t)=$s }
open my $o,'>:raw',"../index.html" or die $!; print $o $h; close $o;
